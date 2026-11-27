import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { proto } from 'baileys';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigError, loadConfig } from '../src/config.js';
import {
  decodeMediaKey,
  downloadMedia,
  MediaRequestError,
  MediaTimeoutError,
  resolveMediaSource,
  resolveMediaType,
  sniffMimeType,
} from '../src/media/download.js';
import { IdempotencyStore } from '../src/messages/idempotency.js';
import { JidResolver, phoneCandidates, RecipientNotOnWhatsAppError, toDigits } from '../src/messages/jid.js';
import { buildMessageContent, buildVcard, SendPayloadError } from '../src/messages/send.js';
import { credsFingerprint, isPaired, readCredsFile, useAtomicFileAuthState } from '../src/instances/auth-state.js';
import { instanceDirName, InstanceRegistry } from '../src/instances/registry.js';
import { createVersionResolver } from '../src/instances/version.js';
import { silentLogger } from './helpers.js';

describe('loadConfig', () => {
  it('recusa subir sem BROKER_API_KEY', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ BROKER_API_KEY: '   ' })).toThrow(/BROKER_API_KEY/);
  });

  it('aplica os defaults combinados', () => {
    const config = loadConfig({ BROKER_API_KEY: 'k' }, '/srv/broker');
    expect(config).toMatchObject({
      port: 4100,
      host: '0.0.0.0',
      apiKey: 'k',
      dataDir: '/srv/broker/data',
      webhook: { defaultUrl: null, apiKey: 'k', hmacSecret: null },
      forwardGroups: false,
      forwardHistory: false,
      browserName: 'LeadEngine',
      logLevel: 'info',
      baileysLogLevel: 'warn',
      waVersion: null,
    });
  });

  it('lê todas as variáveis', () => {
    const config = loadConfig({
      BROKER_API_KEY: 'k',
      PORT: '4199',
      HOST: '127.0.0.1',
      BROKER_DATA_DIR: '/data',
      BROKER_WEBHOOK_URL: 'http://api:4000/api/integrations/whatsapp/webhook',
      BROKER_WEBHOOK_API_KEY: 'wk',
      BROKER_WEBHOOK_HMAC_SECRET: 's',
      BROKER_FORWARD_GROUPS: 'true',
      BROKER_FORWARD_HISTORY: '1',
      BROKER_BROWSER_NAME: 'Minha Loja',
      BROKER_LOG_LEVEL: 'debug',
      BROKER_BAILEYS_LOG_LEVEL: 'error',
      BROKER_WA_VERSION: '2.3000.1029496207',
    });
    expect(config).toMatchObject({
      port: 4199,
      host: '127.0.0.1',
      dataDir: '/data',
      webhook: { defaultUrl: 'http://api:4000/api/integrations/whatsapp/webhook', apiKey: 'wk', hmacSecret: 's' },
      forwardGroups: true,
      forwardHistory: true,
      browserName: 'Minha Loja',
      logLevel: 'debug',
      baileysLogLevel: 'error',
      waVersion: [2, 3000, 1029496207],
    });
  });

  it('valida formatos; HMAC ausente só impede o boot em produção', () => {
    expect(() => loadConfig({ BROKER_API_KEY: 'k', BROKER_WA_VERSION: '2.3000' })).toThrow(/BROKER_WA_VERSION/);
    expect(() => loadConfig({ BROKER_API_KEY: 'k', BROKER_WEBHOOK_URL: 'api:4000' })).toThrow(/BROKER_WEBHOOK_URL/);
    expect(() => loadConfig({ BROKER_API_KEY: 'k', BROKER_FORWARD_GROUPS: 'talvez' })).toThrow(/BROKER_FORWARD_GROUPS/);
    expect(loadConfig({ BROKER_API_KEY: 'k' }).webhook.hmacSecret).toBeNull();
    expect(loadConfig({ BROKER_API_KEY: 'k', NODE_ENV: 'test' }).webhook.hmacSecret).toBeNull();
    // Em produção a API exige assinatura (401 sem ela): sem o segredo todo webhook se perderia em silêncio.
    expect(() => loadConfig({ BROKER_API_KEY: 'k', NODE_ENV: 'production' })).toThrow(/BROKER_WEBHOOK_HMAC_SECRET/);
    expect(() => loadConfig({ BROKER_API_KEY: 'k', NODE_ENV: ' Production ', BROKER_WEBHOOK_HMAC_SECRET: ' ' })).toThrow(
      ConfigError,
    );
    expect(loadConfig({ BROKER_API_KEY: 'k', NODE_ENV: 'production', BROKER_WEBHOOK_HMAC_SECRET: 's' }).nodeEnv).toBe('production');
  });
});

describe('JIDs e o 9º dígito brasileiro', () => {
  it('gera as variantes certas', () => {
    expect(toDigits('+55 (11) 98888-7777')).toBe('5511988887777');
    expect(phoneCandidates('5511988887777')).toEqual(['5511988887777', '551188887777']);
    expect(phoneCandidates('551188887777')).toEqual(['551188887777', '5511988887777']);
    expect(phoneCandidates('551133334444')).toEqual(['551133334444']); // fixo
    expect(phoneCandidates('5511933334444')).toEqual(['5511933334444']); // sem o 9 viraria fixo
    expect(phoneCandidates('14155552671')).toEqual(['14155552671']);
  });

  it('pergunta ao WhatsApp, prefere o número informado e usa o JID devolvido', async () => {
    const resolver = new JidResolver();
    const onWhatsApp = vi.fn(async (...numbers: string[]) => {
      expect(numbers).toEqual(['+5511988887777', '+551188887777']);
      return [
        { jid: '551188887777@s.whatsapp.net', exists: true },
        { jid: '5511988887777@s.whatsapp.net', exists: false },
      ];
    });
    expect(await resolver.resolve('+5511988887777', onWhatsApp)).toBe('551188887777@s.whatsapp.net');
    expect(await resolver.resolve('5511988887777', onWhatsApp)).toBe('551188887777@s.whatsapp.net');
    expect(onWhatsApp).toHaveBeenCalledTimes(1); // cache
  });

  it('aceita o JID normalizado pelo servidor mesmo que não bata com as variantes', async () => {
    const resolver = new JidResolver();
    const jid = await resolver.resolve('+5511988887777', async () => [{ jid: '551188887777:0@s.whatsapp.net', exists: true }]);
    expect(jid).toBe('551188887777@s.whatsapp.net');
  });

  it('falha quando nenhuma variante existe e repassa JIDs completos', async () => {
    const resolver = new JidResolver();
    await expect(resolver.resolve('+5511988887777', async () => [])).rejects.toBeInstanceOf(RecipientNotOnWhatsAppError);
    await expect(resolver.resolve('+12', async () => [])).rejects.toThrow(/inválido/);
    const lookup = vi.fn();
    expect(await resolver.resolve('120363@g.us', lookup)).toBe('120363@g.us');
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('conteúdo de envio', () => {
  it('texto, template e localização', () => {
    expect(buildMessageContent({ type: 'text', text: 'oi' }, 'text')).toEqual({ text: 'oi', linkPreview: null });
    expect(buildMessageContent({ message: 'oi' }, 'text')).toEqual({ text: 'oi', linkPreview: null });
    expect(buildMessageContent({ type: 'template', template: { name: 'boas_vindas' }, message: 'Bem-vindo!' }, 'text')).toEqual({
      text: 'Bem-vindo!',
      linkPreview: null,
    });
    expect(
      buildMessageContent({ type: 'location', location: { latitude: -23.5, longitude: -46.6, name: 'Loja', address: 'Rua A' } }, 'text'),
    ).toEqual({ location: { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'Loja', address: 'Rua A' } });
    expect(() => buildMessageContent({ type: 'text' }, 'text')).toThrow(SendPayloadError);
    expect(() => buildMessageContent({ type: 'location', location: { latitude: 200, longitude: 0 } }, 'text')).toThrow(SendPayloadError);
    expect(() => buildMessageContent({ type: 'poll' }, 'text')).toThrow(/não suportado/);
  });

  it('contato vira vCard 3.0 com waid', () => {
    const content = buildMessageContent(
      { type: 'contact', contact: { fullName: 'João; Silva', phones: [{ phoneNumber: '+55 11 98888-7777', waId: '5511988887777' }] } },
      'text',
    ) as { contacts: { displayName: string; contacts: { vcard: string }[] } };
    expect(content.contacts.displayName).toBe('João; Silva');
    expect(content.contacts.contacts[0]!.vcard).toBe(
      ['BEGIN:VCARD', 'VERSION:3.0', 'FN:João\\; Silva', 'N:;João\\; Silva;;;', 'TEL;type=CELL;type=VOICE;waid=5511988887777:+55 11 98888-7777', 'END:VCARD'].join('\n'),
    );

    const many = buildMessageContent(
      { type: 'contact', contacts: [{ name: 'Ana', phones: ['5511911112222'] }, 'BEGIN:VCARD\nVERSION:3.0\nFN:Bia\nEND:VCARD'] },
      'text',
    ) as { contacts: { displayName: string; contacts: { displayName: string }[] } };
    expect(many.contacts.displayName).toBe('2 contatos');
    expect(many.contacts.contacts.map((card) => card.displayName)).toEqual(['Ana', 'Bia']);
    expect(buildVcard({ name: 'X', organization: 'ACME', emails: ['a@b.c'] })).toContain('ORG:ACME;\nEMAIL;type=INTERNET:a@b.c');
  });

  it('mídias: imagem/vídeo com legenda, áudio ogg como voz, documento com nome', () => {
    const media = (type: string, extra: Record<string, unknown> = {}) =>
      buildMessageContent({ type, caption: 'Legenda', message: 'Legenda', media: { url: 'https://cdn.x/a/arquivo%20final.pdf?sig=1', ...extra } }, 'media');

    expect(media('image', { mimetype: 'image/png' })).toEqual({
      image: { url: 'https://cdn.x/a/arquivo%20final.pdf?sig=1' },
      caption: 'Legenda',
      mimetype: 'image/png',
    });
    expect(media('video')).toEqual({ video: { url: 'https://cdn.x/a/arquivo%20final.pdf?sig=1' }, caption: 'Legenda' });
    expect(media('audio', { mimetype: 'audio/ogg' })).toEqual({
      audio: { url: 'https://cdn.x/a/arquivo%20final.pdf?sig=1' },
      ptt: true,
      mimetype: 'audio/ogg; codecs=opus',
    });
    expect(media('audio', { mimetype: 'audio/mpeg' })).toEqual({ audio: { url: 'https://cdn.x/a/arquivo%20final.pdf?sig=1' }, mimetype: 'audio/mpeg' });
    expect(media('document')).toEqual({
      document: { url: 'https://cdn.x/a/arquivo%20final.pdf?sig=1' },
      mimetype: 'application/octet-stream',
      fileName: 'arquivo final.pdf',
      caption: 'Legenda',
    });
    expect(buildMessageContent({ media: { url: 'https://x/v.mp4', mimetype: 'video/mp4' } }, 'media')).toEqual({
      video: { url: 'https://x/v.mp4' },
      mimetype: 'video/mp4',
    });
    expect(() => buildMessageContent({ type: 'image', media: { url: 'file:///etc/passwd' } }, 'media')).toThrow(/http/);
    expect(() => buildMessageContent({ type: 'image' }, 'media')).toThrow(/media.url/);
  });
});

describe('download de mídia', () => {
  it('valida entrada e mapeia tipos', async () => {
    expect(resolveMediaType('IMAGE')).toBe('image');
    expect(resolveMediaType('sticker')).toBe('sticker');
    expect(resolveMediaType('PTT')).toBe('audio');
    expect(resolveMediaType('???')).toBeNull();
    expect(decodeMediaKey(Buffer.alloc(32, 9).toString('base64url'))).toEqual(Buffer.alloc(32, 9));
    expect(decodeMediaKey('curta')).toBeNull();
    await expect(downloadMedia({ mediaKey: 'x' })).rejects.toBeInstanceOf(MediaRequestError);
    await expect(downloadMedia({ directPath: '/v', mediaKey: 'abc', mediaType: 'IMAGE' })).rejects.toThrow(/mediaKey/);
    await expect(
      downloadMedia({ directPath: '/v', mediaKey: Buffer.alloc(32).toString('base64'), mediaType: 'GIFT' }),
    ).rejects.toThrow(/mediaType/);
  });

  it('junta o stream e detecta o MIME; URL completa vai como url', async () => {
    const pdf = Buffer.from('%PDF-1.7 conteúdo');
    const downloader = vi.fn(async () => {
      const stream = new PassThrough();
      stream.end(pdf);
      return stream;
    });
    const result = await downloadMedia(
      { directPath: 'https://mmg.whatsapp.net/d/f/abc.enc', mediaKey: Buffer.alloc(32, 1).toString('base64'), mediaType: 'DOCUMENT' },
      { downloader: downloader as never },
    );
    expect(result).toEqual({ buffer: pdf, mimeType: 'application/pdf' });
    expect(downloader).toHaveBeenCalledWith({ mediaKey: Buffer.alloc(32, 1), url: 'https://mmg.whatsapp.net/d/f/abc.enc' }, 'document');
    expect(sniffMimeType(Buffer.from('OggS....'))).toBe('audio/ogg');
    expect(sniffMimeType(Buffer.from('RIFF\0\0\0\0WEBPVP8'))).toBe('image/webp');
    expect(sniffMimeType(Buffer.from('????ftypisom'))).toBe('video/mp4');
    expect(sniffMimeType(Buffer.from('texto'))).toBeNull();
  });
});

describe('download de mídia: origem (SSRF) e timeout', () => {
  const mediaKey = Buffer.alloc(32, 1).toString('base64');

  it('só aceita o CDN do WhatsApp; directPath sem barra ganha a barra (como a API faz)', () => {
    expect(resolveMediaSource('/v/t62.7118-24/abc.enc?ccb=11-4')).toEqual({ directPath: '/v/t62.7118-24/abc.enc?ccb=11-4' });
    expect(resolveMediaSource('v/t62/abc.enc')).toEqual({ directPath: '/v/t62/abc.enc' });
    // `https://mmg.whatsapp.net` + `@host/x` sem a barra iria para outro host: com a barra fica no CDN.
    expect(resolveMediaSource('@169.254.169.254/latest')).toEqual({ directPath: '/@169.254.169.254/latest' });
    expect(resolveMediaSource('https://mmg.whatsapp.net/d/f/abc.enc')).toEqual({ url: 'https://mmg.whatsapp.net/d/f/abc.enc' });
    expect(resolveMediaSource('https://media.fcgh1-1.fna.whatsapp.net/v/x.enc')).toEqual({
      url: 'https://media.fcgh1-1.fna.whatsapp.net/v/x.enc',
    });

    for (const hostile of [
      'http://mmg.whatsapp.net/v/x.enc',
      'https://169.254.169.254/latest/meta-data',
      'https://evil.com/x',
      'https://whatsapp.net.evil.com/x',
      'https://mmg.whatsapp.net@evil.com/x',
      'https://user:pw@mmg.whatsapp.net/x',
      'https://mmg.whatsapp.net:8443/x',
      'file:///etc/passwd',
      'http://localhost:4000/api',
      '/v/x\\@evil.com',
      '/v/x y',
      '/v/x\nHost: evil',
    ]) {
      expect(() => resolveMediaSource(hostile), hostile).toThrow(MediaRequestError);
    }
  });

  it('URL fora do CDN nem chega ao downloader', async () => {
    const downloader = vi.fn();
    await expect(
      downloadMedia({ directPath: 'http://postgres:5432/', mediaKey, mediaType: 'IMAGE' }, { downloader: downloader as never }),
    ).rejects.toBeInstanceOf(MediaRequestError);
    expect(downloader).not.toHaveBeenCalled();
  });

  it('CDN que não responde ou para no meio: MediaTimeoutError e o stream é fechado', async () => {
    vi.useFakeTimers();
    try {
      const hanging = vi.fn(() => new Promise<never>(() => undefined));
      const first = downloadMedia({ directPath: '/v/x', mediaKey, mediaType: 'IMAGE' }, { downloader: hanging as never, timeoutMs: 1_000 });
      const firstAssertion = expect(first).rejects.toBeInstanceOf(MediaTimeoutError);
      await vi.advanceTimersByTimeAsync(1_000);
      await firstAssertion;

      const stalled = new PassThrough();
      stalled.write(Buffer.from('parcial'));
      const second = downloadMedia(
        { directPath: '/v/x', mediaKey, mediaType: 'IMAGE' },
        { downloader: (async () => stalled) as never, timeoutMs: 1_000 },
      );
      const secondAssertion = expect(second).rejects.toBeInstanceOf(MediaTimeoutError);
      await vi.advanceTimersByTimeAsync(1_000);
      await secondAssertion;
      expect(stalled.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('IdempotencyStore', () => {
  it('guarda sucesso por TTL, compartilha execução concorrente e não guarda falha', async () => {
    let now = 0;
    const store = new IdempotencyStore<number>({ ttlMs: 1_000, now: () => now });
    let calls = 0;
    const task = async () => ++calls;
    const [a, b] = await Promise.all([store.run('k', task), store.run('k', task)]);
    expect([a.value, b.value, calls]).toEqual([1, 1, 1]);
    expect(b.replayed).toBe(true);
    expect(await store.run('k', task)).toEqual({ value: 1, replayed: true });
    now = 1_000;
    expect(await store.run('k', task)).toEqual({ value: 2, replayed: false });
    await expect(store.run('f', async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await store.run('f', task)).toEqual({ value: 3, replayed: false });
    expect(await store.run(null, task)).toEqual({ value: 4, replayed: false });
  });
});

describe('estado de autenticação em arquivo (atômico)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'wa-auth-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('salva e recarrega creds e chaves no layout do useMultiFileAuthState', async () => {
    const first = await useAtomicFileAuthState(dir);
    first.state.creds.me = { id: '5511988887777:1@s.whatsapp.net' };
    first.state.creds.account = proto.ADVSignedDeviceIdentity.fromObject({ details: Buffer.from('d') });
    await first.saveCreds();
    await first.state.keys.set({
      'pre-key': { '1': { private: Buffer.alloc(32, 1), public: Buffer.alloc(32, 2) } },
      session: { '5511:1.0': Buffer.from('sessao') },
      'app-state-sync-key': { AAA: { keyData: Buffer.from('kd') } },
    });

    const files = (await readdir(dir)).sort();
    expect(files).toEqual(['app-state-sync-key-AAA.json', 'creds.json', 'pre-key-1.json', 'session-5511-1.0.json']);

    const second = await useAtomicFileAuthState(dir);
    expect(second.state.creds.me?.id).toBe('5511988887777:1@s.whatsapp.net');
    expect(isPaired(second.state.creds)).toBe(true);
    expect(isPaired(await readCredsFile(dir))).toBe(true);
    const preKeys = await second.state.keys.get('pre-key', ['1', '2']);
    expect(Buffer.from(preKeys['1']!.public)).toEqual(Buffer.alloc(32, 2));
    expect(preKeys['2']).toBeUndefined();
    const appKeys = await second.state.keys.get('app-state-sync-key', ['AAA']);
    expect(appKeys.AAA).toBeInstanceOf(proto.Message.AppStateSyncKeyData);

    await second.state.keys.set({ 'pre-key': { '1': null } });
    expect(await readdir(dir)).not.toContain('pre-key-1.json');
    expect((await readdir(dir)).some((file) => file.endsWith('.tmp'))).toBe(false);
  });

  it('creds.json corrompido vai para quarentena e o estado recomeça', async () => {
    await writeFile(path.join(dir, 'creds.json'), '{"noiseKey": {"private": ');
    const state = await useAtomicFileAuthState(dir, silentLogger);
    expect(isPaired(state.state.creds)).toBe(false);
    const files = await readdir(dir);
    expect(files.some((file) => file.startsWith('creds.json.corrupt-'))).toBe(true);
  });

  it('credsFingerprint: estável para as mesmas credenciais (inclusive relidas do disco), muda com credenciais novas', async () => {
    const auth = await useAtomicFileAuthState(path.join(dir, 'fp'));
    await auth.saveCreds();
    const reloaded = await useAtomicFileAuthState(path.join(dir, 'fp'));
    const fingerprint = credsFingerprint(auth.state.creds);
    expect(fingerprint).toMatch(/^[a-f0-9]{32}$/);
    expect(credsFingerprint(reloaded.state.creds)).toBe(fingerprint);
    const other = await useAtomicFileAuthState(path.join(dir, 'fp-2'));
    expect(credsFingerprint(other.state.creds)).not.toBe(fingerprint);
    expect(credsFingerprint(null)).toBeNull();
    expect(credsFingerprint({})).toBeNull();
  });

  it('isPaired: registered (código) ou me+account (QR)', () => {
    expect(isPaired(null)).toBe(false);
    expect(isPaired({ registered: true })).toBe(true);
    expect(isPaired({ me: { id: 'x' } })).toBe(false); // pedido de código ainda não concluído
    expect(isPaired({ me: { id: 'x' }, account: {} as never })).toBe(true);
  });
});

describe('InstanceRegistry', () => {
  it('persiste meta.json em diretório seguro para qualquer id', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'wa-reg-'));
    try {
      const registry = new InstanceRegistry(dataDir);
      const id = 'Loja/Centro São Paulo @1';
      await registry.save({ id, name: 'Loja', tenantId: 't1', webhookUrl: null, createdAt: '2026-01-01T00:00:00.000Z' });
      expect(path.basename(registry.dirFor(id))).toBe(instanceDirName(id));
      expect(instanceDirName(id)).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(instanceDirName('x'.repeat(300))).toMatch(/^h-[a-f0-9]{64}$/);
      expect(await registry.load()).toEqual([{ id, name: 'Loja', tenantId: 't1', webhookUrl: null, createdAt: '2026-01-01T00:00:00.000Z' }]);
      expect(JSON.parse(await readFile(path.join(registry.dirFor(id), 'meta.json'), 'utf8')).id).toBe(id);
      await registry.remove(id);
      expect(await registry.load()).toEqual([]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('firstConnectedAt/accountState opcionais; bloco inválido é descartado sem perder a instância', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'wa-reg-'));
    try {
      const registry = new InstanceRegistry(dataDir);
      const base = { name: 'Loja', tenantId: 't1', webhookUrl: null, createdAt: '2026-01-01T00:00:00.000Z' };
      await registry.save({ ...base, id: 'ok', firstConnectedAt: '2026-02-01T00:00:00.000Z', accountState: { hardStop: 'LOCKED' } as never });
      await mkdir(registry.dirFor('bad'), { recursive: true });
      await writeFile(
        path.join(registry.dirFor('bad'), 'meta.json'),
        JSON.stringify({ ...base, id: 'bad', firstConnectedAt: 42, accountState: { hardStop: 'NOPE' } }),
      );
      const metas = await registry.load();
      expect(metas.find((meta) => meta.id === 'ok')).toMatchObject({
        firstConnectedAt: '2026-02-01T00:00:00.000Z',
        accountState: { hardStop: 'LOCKED', restrictionActive: false, banEndsAt: null, retryNotBefore: null },
      });
      const bad = metas.find((meta) => meta.id === 'bad');
      expect(bad).toMatchObject({ id: 'bad', firstConnectedAt: null });
      expect(bad?.accountState).toBeUndefined();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('versão do WhatsApp Web', () => {
  it('BROKER_WA_VERSION tem prioridade e nada é buscado', async () => {
    const fetchWaWeb = vi.fn();
    const resolve = createVersionResolver({ logger: silentLogger, override: [2, 3000, 42], fetchWaWeb });
    expect(await resolve()).toEqual([2, 3000, 42]);
    expect(fetchWaWeb).not.toHaveBeenCalled();
  });

  it('web.whatsapp.com → master do Baileys → embutida', async () => {
    const fromWeb = createVersionResolver({
      logger: silentLogger,
      fetchWaWeb: async () => ({ version: [2, 3000, 100], isLatest: true }),
      fetchBaileys: async () => ({ version: [2, 3000, 50], isLatest: true }),
    });
    expect(await fromWeb()).toEqual([2, 3000, 100]);

    const fromBaileys = createVersionResolver({
      logger: silentLogger,
      fetchWaWeb: async () => ({ version: [2, 3000, 1], isLatest: false, error: new Error('403') }),
      fetchBaileys: async () => ({ version: [2, 3000, 50], isLatest: true }),
    });
    expect(await fromBaileys()).toEqual([2, 3000, 50]);

    const bundled = createVersionResolver({
      logger: silentLogger,
      timeoutMs: 20,
      fetchWaWeb: () => new Promise(() => undefined), // nunca responde: cai no timeout
      fetchBaileys: async () => {
        throw new Error('offline');
      },
      bundled: [2, 3000, 7],
    });
    expect(await bundled()).toEqual([2, 3000, 7]);
  });

  it('reaproveita a versão descoberta dentro do TTL', async () => {
    let now = 0;
    const fetchWaWeb = vi.fn(async () => ({ version: [2, 3000, 100] as [number, number, number], isLatest: true }));
    const resolve = createVersionResolver({ logger: silentLogger, fetchWaWeb, ttlMs: 1_000, now: () => now });
    await resolve();
    await resolve();
    expect(fetchWaWeb).toHaveBeenCalledTimes(1);
    now = 1_001;
    await resolve();
    expect(fetchWaWeb).toHaveBeenCalledTimes(2);
  });
});

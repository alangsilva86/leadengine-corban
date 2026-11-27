import { PassThrough } from 'node:stream';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Downloader } from '../src/media/download.js';
import { MediaFetchError, type OutboundMediaFetcher } from '../src/media/outbound.js';
import { IDEMPOTENCY_JOURNAL_FILE } from '../src/instances/manager.js';
import { createApp } from '../src/server.js';
import { API_KEY, makeManager, silentLogger, tick, type ManagerHarness } from './helpers.js';

/**
 * Cópia do algoritmo de apps/api/src/services/whatsapp-broker-client.ts (findSessionPayloads, ~linha 1369):
 * a API varre o JSON em largura e trata como instância QUALQUER objeto com uma destas chaves.
 */
const findSessionPayloads = (value: unknown): Record<string, unknown>[] => {
  const sessions: Record<string, unknown>[] = [];
  const visited = new Set<unknown>();
  const queue: Record<string, unknown>[] = [];
  const enqueue = (entry: unknown): void => {
    if (!entry || visited.has(entry)) return;
    if (Array.isArray(entry)) {
      visited.add(entry);
      entry.forEach(enqueue);
      return;
    }
    if (typeof entry === 'object') {
      visited.add(entry);
      queue.push(entry as Record<string, unknown>);
    }
  };
  enqueue(value);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (['id', '_id', 'sessionId', 'instanceId', 'status', 'metadata'].some((key) => key in current)) sessions.push(current);
    Object.values(current).forEach(enqueue);
  }
  return sessions;
};

const INSTANCE_KEYS = [
  'id',
  'instanceId',
  'name',
  'tenantId',
  'status',
  'connected',
  'phoneNumber',
  'jid',
  'qr',
  'qrExpiresAt',
  'createdAt',
  'lastActivity',
  'lastError',
  'restrictionActive',
  'restrictionEndsAt',
  'restrictionType',
  'newChatCapStatus',
  'newChatQuotaTotal',
  'newChatQuotaUsed',
  'newChatCycleEndsAt',
  'banReasonCode',
  'banEndsAt',
  'firstConnectedAt',
];

const expectFlatInstance = (instance: Record<string, unknown>) => {
  for (const key of INSTANCE_KEYS) expect(instance).toHaveProperty(key);
  expect(typeof instance.connected).toBe('boolean');
  expect(instance).not.toHaveProperty('code');
  for (const value of Object.values(instance)) {
    expect(value === null || typeof value !== 'object').toBe(true);
  }
};

describe('HTTP do broker (E1–E12) com sessões falsas', () => {
  let harness: ManagerHarness;
  let app: ReturnType<typeof createApp>;
  const downloader = vi.fn<Downloader>();
  const fetchMedia = vi.fn<OutboundMediaFetcher>();

  const api = () => ({
    get: (url: string) => request(app).get(url).set('X-API-Key', API_KEY).set('Accept', 'application/json'),
    post: (url: string) => request(app).post(url).set('X-API-Key', API_KEY).set('Accept', 'application/json'),
    delete: (url: string) => request(app).delete(url).set('X-API-Key', API_KEY),
  });

  const createInstance = (id: string, tenantId = 'tenant-1') =>
    api()
      .post(`/instances?tenantId=${encodeURIComponent(tenantId)}`)
      .set('X-Tenant-Id', tenantId)
      .send({ name: id, id, instanceId: id, webhookUrl: 'http://api:4000/api/integrations/whatsapp/webhook', verifyToken: 'vt' });

  const connect = async (id: string) => {
    await createInstance(id).expect(201);
    await tick();
    harness.lastSocket().open();
    await tick();
  };

  beforeEach(async () => {
    downloader.mockReset();
    fetchMedia.mockReset();
    harness = await makeManager({ downloader, fetchMedia });
    app = createApp({ service: harness.manager, apiKey: API_KEY, logger: silentLogger });
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  describe('autenticação', () => {
    it('GET /health é público e responde JSON', async () => {
      const response = await request(app).get('/health').expect(200);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.body).toEqual({ ok: true });
      await api().get('/health').expect(200, { ok: true });
    });

    it('rejeita sem chave, com chave errada e aceita Bearer', async () => {
      const missing = await request(app).get('/instances').expect(401);
      expect(missing.body.error.code).toBe('UNAUTHORIZED');
      await request(app).get('/instances').set('X-API-Key', 'errada').expect(401);
      await request(app).get('/instances').set('X-API-Key', `${API_KEY}x`).expect(401);
      await request(app).get('/instances').set('Authorization', `Bearer ${API_KEY}`).expect(200);
      await request(app).post('/instances/x/send-text').send({ to: '+5511988887777' }).expect(401);
    });
  });

  describe('E2/E3 listar e criar', () => {
    it('cria (201), é idempotente para o mesmo tenant (200) e dá 409 para outro tenant', async () => {
      const created = await createInstance('loja-1').expect(201);
      const instance = created.body.instance as Record<string, unknown>;
      expectFlatInstance(instance);
      expect(instance).toMatchObject({ id: 'loja-1', instanceId: 'loja-1', tenantId: 'tenant-1', connected: false });
      // Ainda não pareado: a API recebe `disconnected` (ver toApiStatus), nunca "conectando".
      expect(instance.status).toBe('disconnected');
      // A API pega o primeiro objeto "com cara de instância": tem de ser a própria instância, e só ela.
      expect(findSessionPayloads(created.body)).toEqual([instance]);

      await tick();
      expect(harness.sockets).toHaveLength(1); // sessão sobe logo no create

      const again = await createInstance('loja-1').expect(200);
      expect(again.body.instance.id).toBe('loja-1');
      expect(harness.sockets).toHaveLength(1);

      const conflict = await createInstance('loja-1', 'tenant-2').expect(409);
      expect(conflict.body).toEqual({
        error: { code: 'INSTANCE_ALREADY_EXISTS', message: expect.any(String), requestId: expect.any(String) },
      });
    });

    it('exige tenant no create', async () => {
      const response = await api().post('/instances').send({ id: 'x', name: 'x' }).expect(400);
      expect(response.body.error.code).toBe('TENANT_REQUIRED');
    });

    it('filtra por tenant e devolve envelope sem chaves de instância', async () => {
      await createInstance('a', 'tenant-1').expect(201);
      await createInstance('b', 'tenant-2').expect(201);

      const mine = await api().get('/instances?tenantId=tenant-1').set('X-Tenant-Id', 'tenant-1').expect(200);
      expect(Object.keys(mine.body)).toEqual(['instances']);
      expect(mine.body.instances.map((entry: { id: string }) => entry.id)).toEqual(['a']);
      const sessions = findSessionPayloads(mine.body);
      expect(sessions).toHaveLength(1);
      expectFlatInstance(sessions[0]!);

      const all = await api().get('/instances').expect(200);
      expect(all.body.instances.map((entry: { tenantId: string }) => entry.tenantId).sort()).toEqual(['tenant-1', 'tenant-2']);
    });

    it('aceita ids com espaço, acento, barra e @ (codificados na URL)', async () => {
      const id = 'Loja São Paulo/01 @centro';
      await createInstance(id).expect(201);
      const encoded = encodeURIComponent(id);
      const status = await api().get(`/instances/${encoded}/status`).expect(200);
      expect(status.body.id).toBe(id);
      await api().delete(`/instances/${encoded}`).expect(200, { ok: true });
      await api().get(`/instances/${encoded}/status`).expect(404);
    });
  });

  describe('E4/E5 QR e status', () => {
    it('devolve o QR como data URL, com expiração ISO, sem chave `code`', async () => {
      await createInstance('qr-1').expect(201);
      await tick();
      harness.lastSocket().emitQr('2@abc');
      await tick();

      const response = await api().get('/instances/qr-1/qr.png').set('Accept', 'image/png, application/json').expect(200);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expectFlatInstance(response.body);
      // Aguardando leitura: o QR vai junto, mas o status informado é `disconnected` (ver toApiStatus).
      expect(response.body.status).toBe('disconnected');
      expect(response.body.qr).toMatch(/^data:image\/png;base64,/);
      expect(response.body.qrCode).toBe(response.body.qr);
      expect(Date.parse(response.body.qrExpiresAt)).toBeGreaterThan(Date.now() + 50_000);
      expect(response.body.expiresAt).toBe(response.body.qrExpiresAt);

      const status = await api().get('/instances/qr-1/status').expect(200);
      expect(status.body.qr).toBe(response.body.qr);
    });

    it('reinicia a sessão sob demanda quando os QRs expiraram', async () => {
      await createInstance('qr-2').expect(201);
      await tick();
      harness.lastSocket().emitClose(408); // QR refs attempts ended
      await tick();
      const stopped = await api().get('/instances').expect(200);
      expect(stopped.body.instances[0]).toMatchObject({ status: 'disconnected', lastError: 'QR_EXPIRED' });

      const lazy = await api().get('/instances/qr-2/qr.png').expect(200);
      expect(lazy.body).toMatchObject({ status: 'disconnected', qr: null, connected: false });
      await tick();
      expect(harness.sockets).toHaveLength(2);
    });

    it('sinais da conta (restrição, cota, banimento) continuam planos na listagem e no status', async () => {
      await connect('sig-1');
      const socket = harness.lastSocket();
      socket.emitConnection({
        reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date('2026-11-26T10:00:00.000Z'), enforcementType: 'DEFAULT' },
      });
      socket.ev.emit('message-capping.update', {
        total_quota: 50,
        used_quota: 49,
        capping_status: 'SECOND_WARNING',
        cycle_end_timestamp: '1764633600',
      });
      await tick();

      const list = await api().get('/instances?tenantId=tenant-1').set('X-Tenant-Id', 'tenant-1').expect(200);
      const sessions = findSessionPayloads(list.body);
      expect(sessions).toEqual([list.body.instances[0]]);
      expectFlatInstance(sessions[0]!);
      expect(sessions[0]).toMatchObject({
        restrictionActive: true,
        restrictionEndsAt: '2026-11-26T10:00:00.000Z',
        restrictionType: 'DEFAULT',
        newChatCapStatus: 'SECOND_WARNING',
        newChatQuotaTotal: 50,
        newChatQuotaUsed: 49,
        newChatCycleEndsAt: '2025-12-02T00:00:00.000Z',
        banReasonCode: null,
        banEndsAt: null,
        firstConnectedAt: expect.any(String),
      });

      socket.emitClose(402, { reason: '402', code: '101', expire: '86400' });
      await tick();
      const status = await api().get('/instances/sig-1/status').expect(200);
      expectFlatInstance(status.body);
      expect(findSessionPayloads(status.body)).toEqual([status.body]);
      expect(status.body).toMatchObject({ status: 'disconnected', lastError: 'TEMPORARILY_BANNED', banReasonCode: 101 });
      expect(Date.parse(status.body.banEndsAt)).toBeGreaterThan(Date.now() + 86_000_000);
      await tick();
      expect(harness.sockets).toHaveLength(1); // GET status não sobe a sessão de um número banido
    });

    it('conectado: qr nulo e connected=true', async () => {
      await connect('qr-3');
      const response = await api().get('/instances/qr-3/qr.png').expect(200);
      expect(response.body).toMatchObject({ status: 'connected', connected: true, qr: null, phoneNumber: '5511988887777' });
    });

    it('404 para instância desconhecida ou de outro tenant', async () => {
      const missing = await api().get('/instances/nao-existe/qr.png').expect(404);
      expect(missing.body.error.code).toBe('INSTANCE_NOT_FOUND');
      await createInstance('qr-4').expect(201);
      await api().get('/instances/qr-4/status').set('X-Tenant-Id', 'tenant-2').expect(404);
    });
  });

  describe('E6/E7/E8 logout, wipe e delete', () => {
    it('logout sem conexão → 409 SESSION_NOT_CONNECTED; conectado → 200 e wipe', async () => {
      await createInstance('l-1').expect(201);
      const notConnected = await api().post('/instances/l-1/logout').expect(409);
      expect(notConnected.body.error.code).toBe('SESSION_NOT_CONNECTED');

      await connect('l-2');
      const socket = harness.lastSocket();
      await api().post('/instances/l-2/logout').expect(200, { ok: true });
      expect(socket.logout).toHaveBeenCalledTimes(1);
      const after = await api().get('/instances/l-2/status').expect(200);
      expect(after.body.connected).toBe(false);

      await api().post('/instances/nope/logout').expect(404);
    });

    it('wipe e delete', async () => {
      await connect('w-1');
      await api().post('/instances/w-1/session/wipe').expect(200, { ok: true });
      expect(harness.lastSocket().end).toHaveBeenCalled();
      await api().post('/instances/nope/session/wipe').expect(404);

      await api().delete('/instances/w-1').expect(200, { ok: true });
      const list = await api().get('/instances').expect(200);
      expect(list.body.instances).toEqual([]);
      const missing = await api().delete('/instances/w-1').expect(404);
      expect(missing.body.error.code).toBe('INSTANCE_NOT_FOUND');
    });
  });

  describe('E9/E10 envios', () => {
    it('409 quando não conectado e 422 sem destinatário', async () => {
      await createInstance('s-1').expect(201);
      const response = await api().post('/instances/s-1/send-text').send({ to: '+5511988887777', type: 'text', text: 'oi' });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('SESSION_NOT_CONNECTED');
      await api().post('/instances/s-1/send-text').send({ text: 'oi' }).expect(422);
    });

    it('envia texto, devolve o id do WhatsApp (sem externalId) e respeita Idempotency-Key', async () => {
      await connect('s-2');
      const socket = harness.lastSocket();
      const body = {
        sessionId: 's-2',
        instanceId: 's-2',
        to: '+5511988887777',
        type: 'text',
        text: 'Olá!',
        message: 'Olá!',
        externalId: 'id-interno-da-api',
        metadata: { idempotencyKey: 'k1' },
      };

      const first = await api().post('/instances/s-2/send-text').set('Idempotency-Key', 'k1').send(body).expect(200);
      expect(first.body).toEqual({ id: 'WAMSG1', messageId: 'WAMSG1', status: 'SENT', timestamp: expect.any(String) });
      expect(JSON.stringify(first.body)).not.toContain('id-interno-da-api');
      expect(socket.sendMessage).toHaveBeenCalledWith('5511988887777@s.whatsapp.net', { text: 'Olá!', linkPreview: null });

      const replay = await api().post('/instances/s-2/send-text').set('Idempotency-Key', 'k1').send(body).expect(200);
      expect(replay.body).toEqual(first.body);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(socket.sendMessage).toHaveBeenCalledTimes(1);

      const other = await api().post('/instances/s-2/send-text').set('Idempotency-Key', 'k2').send(body).expect(200);
      expect(other.body.id).toBe('WAMSG2');
    });

    it('erro do Baileys no envio vira 502 SEND_FAILED (não 500) e não é guardado na idempotência', async () => {
      await connect('s-5');
      const socket = harness.lastSocket();
      socket.sendMessage.mockRejectedValueOnce(Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }));
      const failed = await api()
        .post('/instances/s-5/send-text')
        .set('Idempotency-Key', 'f1')
        .send({ to: '+5511988887777', text: 'oi' })
        .expect(502);
      expect(failed.body.error).toEqual({ code: 'SEND_FAILED', message: expect.any(String), requestId: expect.any(String) });
      expect(failed.body.error.message).not.toContain('Connection Closed');

      const retried = await api().post('/instances/s-5/send-text').set('Idempotency-Key', 'f1').send({ to: '+5511988887777', text: 'oi' });
      expect(retried.status).toBe(200);
      expect(socket.sendMessage).toHaveBeenCalledTimes(2);
    });

    it('422 INVALID_TO quando o número não está no WhatsApp', async () => {
      await connect('s-3');
      harness.lastSocket().onWhatsApp.mockResolvedValueOnce([{ jid: '5511988887777@s.whatsapp.net', exists: false }]);
      const response = await api().post('/instances/s-3/send-text').send({ to: '+5511988887777', text: 'oi' }).expect(422);
      expect(response.body.error.code).toBe('INVALID_TO');
    });

    it('envia mídia: o broker baixa a URL assinada e entrega o Buffer ao Baileys (nunca a URL)', async () => {
      await connect('s-4');
      const socket = harness.lastSocket();
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
      fetchMedia.mockResolvedValue({ buffer: jpeg, contentType: 'image/jpeg' });
      await api()
        .post('/instances/s-4/send-media')
        .set('Idempotency-Key', 'm1')
        .send({
          to: '+5511988887777',
          type: 'image',
          caption: 'Foto',
          message: 'Foto',
          media: { url: 'https://files.example/a.jpg?sig=1', mimetype: 'image/jpeg' },
        })
        .expect(200);
      expect(fetchMedia).toHaveBeenCalledWith(new URL('https://files.example/a.jpg?sig=1'));
      expect(socket.sendMessage).toHaveBeenCalledWith('5511988887777@s.whatsapp.net', {
        image: jpeg,
        caption: 'Foto',
        mimetype: 'image/jpeg',
      });
    });

    it('falha ao baixar media.url: 424 MEDIA_FETCH_FAILED com reason, nada enviado nem guardado', async () => {
      await connect('s-6');
      const socket = harness.lastSocket();
      fetchMedia.mockRejectedValueOnce(new MediaFetchError('HTTP_STATUS', 'HTTP 403'));
      const body = { to: '+5511988887777', type: 'document', media: { url: 'https://files.example/a.pdf' } };
      const failed = await api().post('/instances/s-6/send-media').set('Idempotency-Key', 'mf').send(body).expect(424);
      expect(failed.body.error).toMatchObject({ code: 'MEDIA_FETCH_FAILED', reason: 'HTTP_STATUS' });
      expect(socket.sendMessage).not.toHaveBeenCalled();
      fetchMedia.mockResolvedValueOnce({ buffer: Buffer.from('%PDF'), contentType: 'application/pdf' });
      await api().post('/instances/s-6/send-media').set('Idempotency-Key', 'mf').send(body).expect(200);
      expect(socket.sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('E10 media.url: proteção contra SSRF (fetcher real)', () => {
    const setup = async (media: { allowHttp: boolean; allowedHosts: string[] | null }) => {
      await harness.cleanup();
      harness = await makeManager({ config: { media } });
      app = createApp({ service: harness.manager, apiKey: API_KEY, logger: silentLogger });
      await connect('ssrf');
      return harness.lastSocket();
    };
    const sendMedia = (url: string) =>
      api().post('/instances/ssrf/send-media').set('Idempotency-Key', `k-${url}`).send({ to: '+5511988887777', type: 'image', media: { url } });

    it.each([
      ['http://127.0.0.1:4000/api/uploads/a.jpg', 'PRIVATE_ADDRESS'],
      ['http://169.254.169.254/latest/meta-data/iam/', 'PRIVATE_ADDRESS'],
      ['http://[fd00:ec2::254]/latest/', 'PRIVATE_ADDRESS'],
      ['http://10.0.0.5/a.jpg', 'PRIVATE_ADDRESS'],
      ['http://localhost/a.jpg', 'PRIVATE_ADDRESS'],
    ])('%s → 400 MEDIA_URL_NOT_ALLOWED (%s)', async (url, reason) => {
      const socket = await setup({ allowHttp: true, allowedHosts: null });
      const response = await sendMedia(url).expect(400);
      expect(response.body.error).toEqual({
        code: 'MEDIA_URL_NOT_ALLOWED',
        message: expect.any(String),
        reason,
        details: { reason },
        requestId: expect.any(String),
      });
      expect(socket.sendMessage).not.toHaveBeenCalled();
    });

    it('http em produção e host fora de BROKER_MEDIA_ALLOWED_HOSTS', async () => {
      const socket = await setup({ allowHttp: false, allowedHosts: ['*.supabase.co'] });
      expect((await sendMedia('http://proj.supabase.co/a.jpg').expect(400)).body.error.reason).toBe('PROTOCOL_NOT_ALLOWED');
      expect((await sendMedia('https://evil.example.net/a.jpg').expect(400)).body.error.reason).toBe('HOST_NOT_ALLOWED');
      expect(socket.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('Idempotency-Key persistente (journal em BROKER_DATA_DIR)', () => {
    const body = { to: '+5511988887777', type: 'text', text: 'oi' };
    const stale: ManagerHarness['manager'][] = [];
    afterEach(async () => {
      await Promise.all(stale.splice(0).map((manager) => manager.shutdown()));
    });

    const restart = async (id: string) => {
      // Novo processo sobre o mesmo diretório (o anterior não encerrou: simula OOM/SIGKILL).
      stale.push(harness.manager);
      harness = await makeManager({ dataDir: harness.dataDir, pairedAuth: true });
      app = createApp({ service: harness.manager, apiKey: API_KEY, logger: silentLogger });
      await harness.manager.qrStatus(id); // o fake não grava creds.json: sobe sob demanda
      await tick();
      harness.lastSocket().open();
      await tick();
      return harness.lastSocket();
    };

    it('resposta guardada sobrevive ao restart: retry não reenvia', async () => {
      await connect('p-1');
      const first = await api().post('/instances/p-1/send-text').set('Idempotency-Key', 'k1').send(body).expect(200);
      await harness.manager.shutdown();
      const socket = await restart('p-1');
      const replay = await api().post('/instances/p-1/send-text').set('Idempotency-Key', 'k1').send(body).expect(200);
      expect(replay.body).toEqual(first.body);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(socket.sendMessage).not.toHaveBeenCalled();
    });

    it('envio em andamento quando o processo morreu: retry recebe 502 SEND_OUTCOME_UNKNOWN e não reenvia', async () => {
      await connect('p-2');
      const old = harness.lastSocket();
      old.sendMessage.mockImplementationOnce(() => new Promise(() => undefined)); // morre no meio do envio
      void api().post('/instances/p-2/send-text').set('Idempotency-Key', 'k2').send(body).then(() => undefined);
      await vi.waitFor(() => expect(old.sendMessage).toHaveBeenCalledTimes(1));
      const journal = await readFile(path.join(harness.dataDir, IDEMPOTENCY_JOURNAL_FILE), 'utf8');
      expect(journal).toContain('"s":"p"');

      const socket = await restart('p-2');
      const retried = await api().post('/instances/p-2/send-text').set('Idempotency-Key', 'k2').send(body).expect(502);
      expect(retried.body.error.code).toBe('SEND_OUTCOME_UNKNOWN');
      expect(socket.sendMessage).not.toHaveBeenCalled();
      await api().post('/instances/p-2/send-text').set('Idempotency-Key', 'k3').send(body).expect(200);
      expect(socket.sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('E11 download de mídia', () => {
    const mediaKey = Buffer.alloc(32, 7).toString('base64');

    it('devolve binário com Content-Type detectado e Content-Length', async () => {
      await createInstance('m-1').expect(201);
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
      downloader.mockImplementation(async () => {
        const stream = new PassThrough();
        stream.end(jpeg);
        return stream;
      });

      const response = await api()
        .post('/instances/m-1/media/download')
        .set('Accept', 'application/octet-stream, application/json')
        .send({ directPath: '/v/t62/abc', mediaKey, mediaType: 'IMAGE', messageId: 'X' })
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(response.headers['content-type']).toBe('image/jpeg');
      expect(response.headers['content-length']).toBe(String(jpeg.length));
      expect(Buffer.compare(response.body as Buffer, jpeg)).toBe(0);
      expect(downloader).toHaveBeenCalledWith({ mediaKey: Buffer.alloc(32, 7), directPath: '/v/t62/abc' }, 'image');
    });

    it('400 sem campos e 502 quando o download falha', async () => {
      await createInstance('m-2').expect(201);
      const invalid = await api().post('/instances/m-2/media/download').send({ mediaType: 'IMAGE' }).expect(400);
      expect(invalid.body.error.code).toBe('INVALID_MEDIA_REQUEST');

      downloader.mockRejectedValueOnce(new Error('403 from CDN'));
      const failed = await api()
        .post('/instances/m-2/media/download')
        .send({ directPath: '/v/x', mediaKey, mediaType: 'DOCUMENT' })
        .expect(502);
      expect(failed.body.error.code).toBe('MEDIA_DOWNLOAD_FAILED');
    });
  });

  describe('E12 e erros genéricos', () => {
    it('gera código de pareamento quando a sessão está aguardando login', async () => {
      await createInstance('p-1').expect(201);
      await tick();
      harness.lastSocket().emitQr();
      await tick();
      const response = await api().post('/instances/p-1/pair').send({ phoneNumber: '+55 11 98888-7777' }).expect(200);
      expect(response.body).toEqual({ pairingCode: 'ABCD1234' });
      expect(harness.lastSocket().requestPairingCode).toHaveBeenCalledWith('5511988887777');
      await api().post('/instances/p-1/pair').send({}).expect(400);
    });

    it('rota desconhecida e JSON inválido respondem JSON', async () => {
      const unknown = await api().get('/nada').expect(404);
      expect(unknown.body.error.code).toBe('NOT_FOUND');
      const invalid = await api().post('/instances').set('Content-Type', 'application/json').send('{"x":').expect(400);
      expect(invalid.body.error.code).toBe('INVALID_JSON');
    });
  });
});

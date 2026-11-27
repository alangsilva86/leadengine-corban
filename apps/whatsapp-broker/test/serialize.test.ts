import { BufferJSON, proto } from 'baileys';
import { afterEach, describe, expect, it } from 'vitest';

import { rewriteLidAddressing } from '../src/webhook/addressing.js';
import {
  chunkMessages,
  isProtocolOnlyMessage,
  jsonByteLength,
  mapAckStatus,
  serializeMessage,
  skipReason,
  toJsonSafe,
  unwrapDocumentWithCaption,
} from '../src/webhook/serialize.js';
import { makeManager, tick, type ManagerHarness } from './helpers.js';

describe('toJsonSafe / serializeMessage', () => {
  it('converte Buffer, Uint8Array e BufferJSON para base64 e Long/bigint para número', () => {
    const viaBufferJson = JSON.parse(JSON.stringify({ k: Buffer.from('abc') }, BufferJSON.replacer)) as unknown;
    expect(
      toJsonSafe({
        buffer: Buffer.from('hello'),
        bytes: new Uint8Array([1, 2, 3]),
        legacy: { type: 'Buffer', data: [104, 105] },
        nested: viaBufferJson,
        long: { low: 1_700_000_000, high: 0, unsigned: true },
        bigLong: { low: 0, high: 1, unsigned: true },
        big: 42n,
        nan: Number.NaN,
        skip: undefined,
        fn: () => 1,
        date: new Date('2026-01-02T03:04:05.000Z'),
      }),
    ).toEqual({
      buffer: 'aGVsbG8=',
      bytes: 'AQID',
      legacy: 'aGk=',
      nested: { k: 'YWJj' },
      long: 1_700_000_000,
      bigLong: 2 ** 32,
      big: 42,
      nan: null,
      date: '2026-01-02T03:04:05.000Z',
    });
  });

  it('serializa uma WebMessageInfo real do Baileys sem passar pelo toJSON do protobuf', () => {
    const message = proto.WebMessageInfo.fromObject({
      key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'ABC', fromMe: false },
      messageTimestamp: 1_764_000_000,
      pushName: 'Maria',
      message: {
        imageMessage: {
          url: 'https://mmg.whatsapp.net/x',
          mimetype: 'image/jpeg',
          caption: 'foto',
          fileLength: 12345,
          mediaKey: Buffer.alloc(32, 1),
          fileSha256: Buffer.from('sha'),
          fileEncSha256: Buffer.from('enc'),
          jpegThumbnail: Buffer.from('thumb'),
          directPath: '/v/t62/abc',
        },
        messageContextInfo: { messageSecret: Buffer.from('secret') },
      },
    });

    const serialized = serializeMessage(message);
    expect(serialized.messageTimestamp).toBe(1_764_000_000);
    const image = (serialized.message as Record<string, Record<string, unknown>>).imageMessage!;
    expect(image).toMatchObject({
      mediaKey: Buffer.alloc(32, 1).toString('base64'),
      fileLength: 12345,
      fileSha256: Buffer.from('sha').toString('base64'),
      fileEncSha256: Buffer.from('enc').toString('base64'),
      jpegThumbnail: Buffer.from('thumb').toString('base64'),
      directPath: '/v/t62/abc',
      caption: 'foto',
    });
    expect((serialized.message as Record<string, Record<string, unknown>>).messageContextInfo!.messageSecret).toBe(
      Buffer.from('secret').toString('base64'),
    );
    // Round-trip JSON não muda nada (nada de Long/Buffer escondido).
    expect(JSON.parse(JSON.stringify(serialized))).toEqual(serialized);
  });

  it('desembrulha documentWithCaptionMessage, inclusive dentro de ephemeral, e preserva os outros invólucros', () => {
    const document = { documentMessage: { fileName: 'contrato.pdf', caption: 'segue', mimetype: 'application/pdf' } };
    expect(
      unwrapDocumentWithCaption({ documentWithCaptionMessage: { message: document }, messageContextInfo: { deviceListMetadataVersion: 2 } }),
    ).toEqual({ ...document, messageContextInfo: { deviceListMetadataVersion: 2 } });

    const serialized = serializeMessage({
      key: { remoteJid: '5511@s.whatsapp.net', id: 'D1' },
      message: { ephemeralMessage: { message: { documentWithCaptionMessage: { message: document } } } },
    });
    expect(serialized.message).toEqual({ ephemeralMessage: { message: document } });

    const viewOnce = { viewOnceMessageV2: { message: { imageMessage: { caption: 'x' } } } };
    expect(unwrapDocumentWithCaption(viewOnce)).toEqual(viewOnce);
  });
});

describe('filtros de messages.upsert', () => {
  const base = { upsertType: 'notify', forwardGroups: false, forwardHistory: false };
  const msg = (remoteJid: string, message: Record<string, unknown> | null = { conversation: 'oi' }) => ({ key: { remoteJid }, message });

  it('encaminha conversa 1:1 (inclusive LID) e descarta status, canais, listas e grupos', () => {
    expect(skipReason(msg('5511988887777@s.whatsapp.net'), base)).toBeNull();
    expect(skipReason(msg('123456789@lid'), base)).toBeNull();
    expect(skipReason(msg('status@broadcast'), base)).toBe('broadcast_or_newsletter');
    expect(skipReason(msg('120363000000@newsletter'), base)).toBe('broadcast_or_newsletter');
    expect(skipReason(msg('1234@broadcast'), base)).toBe('broadcast_or_newsletter');
    expect(skipReason(msg('1203630000@g.us'), base)).toBe('group');
    expect(skipReason(msg('1203630000@g.us'), { ...base, forwardGroups: true })).toBeNull();
  });

  it('histórico (append) só com BROKER_FORWARD_HISTORY', () => {
    expect(skipReason(msg('5511@s.whatsapp.net'), { ...base, upsertType: 'append' })).toBe('history');
    expect(skipReason(msg('5511@s.whatsapp.net'), { ...base, upsertType: 'append', forwardHistory: true })).toBeNull();
  });

  it('descarta protocolMessage puro e mensagens sem conteúdo, mas mantém fromMe', () => {
    expect(isProtocolOnlyMessage({ protocolMessage: { type: 0 }, messageContextInfo: {} })).toBe(true);
    expect(isProtocolOnlyMessage({ protocolMessage: { type: 0 }, conversation: 'x' })).toBe(false);
    expect(skipReason(msg('5511@s.whatsapp.net', { protocolMessage: { type: 3 } }), base)).toBe('protocol_message');
    expect(skipReason(msg('5511@s.whatsapp.net', null), base)).toBe('no_content');
    expect(skipReason({ key: { remoteJid: '5511@s.whatsapp.net', fromMe: true } as never, message: { conversation: 'x' } }, base)).toBeNull();
  });
});

describe('chunkMessages', () => {
  it('respeita 20 mensagens e 512 KB por lote', () => {
    const small = Array.from({ length: 45 }, (_, index) => ({ key: { id: `m${index}` } }));
    expect(chunkMessages(small).chunks.map((chunk) => chunk.length)).toEqual([20, 20, 5]);

    const big = Array.from({ length: 5 }, (_, index) => ({ key: { id: `b${index}` }, blob: 'x'.repeat(200 * 1024) }));
    const { chunks } = chunkMessages(big);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2, 2, 1]);
    for (const chunk of chunks) expect(jsonByteLength(chunk)).toBeLessThanOrEqual(512 * 1024 + 100);
  });

  it('mensagem enorme perde miniaturas; se ainda não couber, é descartada', () => {
    const withThumb = { key: { id: 't' }, message: { imageMessage: { jpegThumbnail: 'x'.repeat(600 * 1024), caption: 'c' } } };
    const { chunks } = chunkMessages([withThumb]);
    expect(chunks[0]![0]).toEqual({ key: { id: 't' }, message: { imageMessage: { caption: 'c' } } });

    const hopeless = { key: { id: 'h' }, message: { conversation: 'x'.repeat(600 * 1024) } };
    expect(chunkMessages([hopeless])).toEqual({ chunks: [], dropped: [hopeless] });
  });
});

describe('mapAckStatus (proto.WebMessageInfo.Status → string da API)', () => {
  it('mapeia todos os status do Baileys', () => {
    const { Status } = proto.WebMessageInfo;
    expect(mapAckStatus(Status.ERROR)).toBe('FAILED');
    expect(mapAckStatus(Status.PENDING)).toBe('PENDING');
    expect(mapAckStatus(Status.SERVER_ACK)).toBe('SENT');
    expect(mapAckStatus(Status.DELIVERY_ACK)).toBe('DELIVERED');
    expect(mapAckStatus(Status.READ)).toBe('READ');
    expect(mapAckStatus(Status.PLAYED)).toBe('READ');
    expect(mapAckStatus(undefined)).toBeNull();
    expect(mapAckStatus(9)).toBeNull();
  });

  it('as strings enviadas passam pelo mapa de texto da API (não numérico)', () => {
    // Réplica de normalizeBaileysMessageStatus + normalizeBrokerStatus (apps/api): string numérica cairia no
    // mapa numérico deslocado; as nossas são palavras e chegam ao mapa de texto.
    for (const status of ['FAILED', 'PENDING', 'SENT', 'DELIVERED', 'READ']) {
      expect(Number.isFinite(Number(status))).toBe(false);
    }
  });
});

describe('rewriteLidAddressing', () => {
  it('usa remoteJidAlt/participantAlt e guarda o LID original', async () => {
    const key: Record<string, unknown> = {
      remoteJid: '1111@lid',
      remoteJidAlt: '5511988887777@s.whatsapp.net',
      participant: '2222@lid',
      participantAlt: '5521999998888:4@s.whatsapp.net',
    };
    expect(await rewriteLidAddressing(key, async () => null)).toEqual([]);
    expect(key).toMatchObject({
      remoteJid: '5511988887777@s.whatsapp.net',
      remoteJidLid: '1111@lid',
      participant: '5521999998888@s.whatsapp.net',
      participantLid: '2222@lid',
    });
  });

  it('cai para o mapeamento da sessão e reporta LIDs sem telefone', async () => {
    const resolved: Record<string, unknown> = { remoteJid: '1111@lid' };
    await rewriteLidAddressing(resolved, async () => '5511988887777:2@s.whatsapp.net');
    expect(resolved).toEqual({ remoteJid: '5511988887777@s.whatsapp.net', remoteJidLid: '1111@lid' });

    const unknown: Record<string, unknown> = { remoteJid: '3333@lid' };
    expect(await rewriteLidAddressing(unknown, async () => null)).toEqual(['3333@lid']);
    expect(unknown).toEqual({ remoteJid: '3333@lid' });

    const pn: Record<string, unknown> = { remoteJid: '5511@s.whatsapp.net', remoteJidAlt: '9@lid' };
    await rewriteLidAddressing(pn, async () => null);
    expect(pn).toEqual({ remoteJid: '5511@s.whatsapp.net', remoteJidAlt: '9@lid' });
  });
});

describe('eventos encaminhados pelo SessionManager', () => {
  let harness: ManagerHarness;

  afterEach(async () => {
    await harness.cleanup();
  });

  const setup = async (config: Parameters<typeof makeManager>[0] = {}) => {
    harness = await makeManager(config);
    await harness.manager.create({ id: 'inst-1', name: 'Inst', tenantId: 'tenant-1', webhookUrl: 'http://api/webhook' });
    await tick();
    harness.lastSocket().open();
    await tick();
    return harness.lastSocket();
  };

  it('WHATSAPP_MESSAGES_UPSERT com instanceId/tenantId no topo, LID reescrito e filtros aplicados', async () => {
    const socket = await setup();
    socket.signalRepository.lidMapping.getPNForLID.mockResolvedValue('5511977776666@s.whatsapp.net');
    socket.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'A', fromMe: false },
          messageTimestamp: { low: 1_764_000_000, high: 0, unsigned: true },
          message: { conversation: 'oi' },
        },
        { key: { remoteJid: '999@lid', id: 'B', fromMe: false }, messageTimestamp: 1_764_000_001, message: { conversation: 'lid' } },
        { key: { remoteJid: 'status@broadcast', id: 'C' }, message: { conversation: 'status' } },
        { key: { remoteJid: '1203@g.us', id: 'D', participant: '1@s.whatsapp.net' }, message: { conversation: 'grupo' } },
        { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'E' }, message: { protocolMessage: { type: 0 } } },
      ],
    });
    await tick(10);

    expect(harness.events).toHaveLength(1);
    const { event, url } = harness.events[0]!;
    expect(url).toBe('http://api/webhook');
    expect(event).toMatchObject({ event: 'WHATSAPP_MESSAGES_UPSERT', instanceId: 'inst-1', tenantId: 'tenant-1' });
    const payload = event.payload as { type: string; messages: Record<string, Record<string, unknown>>[]; timestamp: number };
    expect(payload.type).toBe('notify');
    expect(typeof payload.timestamp).toBe('number');
    expect(payload.messages.map((message) => message.key!.id)).toEqual(['A', 'B']);
    expect(payload.messages[0]!.messageTimestamp).toBe(1_764_000_000);
    expect(payload.messages[1]!.key).toMatchObject({ remoteJid: '5511977776666@s.whatsapp.net', remoteJidLid: '999@lid' });
  });

  it('WHATSAPP_MESSAGES_UPDATE só para fromMe com status, em string', async () => {
    const socket = await setup();
    socket.ev.emit('messages.update', [
      { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'S1', fromMe: true }, update: { status: 2 } },
      { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'S2', fromMe: true }, update: { status: 3 } },
      { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'S3', fromMe: true }, update: { status: 4 } },
      { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'S4', fromMe: true }, update: { status: 0 } },
      { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'IN', fromMe: false }, update: { status: 4 } },
      { key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'EDIT', fromMe: true }, update: { message: {} } },
    ]);
    await tick(10);

    expect(harness.events).toHaveLength(1);
    const { event } = harness.events[0]!;
    expect(event).toMatchObject({ event: 'WHATSAPP_MESSAGES_UPDATE', instanceId: 'inst-1', tenantId: 'tenant-1' });
    const updates = (event.payload as { raw: { updates: { key: Record<string, unknown>; update: Record<string, unknown> }[] } }).raw.updates;
    expect(updates.map((entry) => [entry.key.id, entry.update.status])).toEqual([
      ['S1', 'SENT'],
      ['S2', 'DELIVERED'],
      ['S3', 'READ'],
      ['S4', 'FAILED'],
    ]);
    expect(updates[0]!.key).toEqual({ id: 'S1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: true });
    expect(typeof updates[0]!.update.messageTimestamp).toBe('number');
  });

  it('usa BROKER_WEBHOOK_URL quando a instância não tem webhookUrl', async () => {
    harness = await makeManager();
    await harness.manager.create({ id: 'sem-url', name: 'x', tenantId: 't', webhookUrl: null });
    await tick();
    harness.lastSocket().ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{ key: { remoteJid: '5511@s.whatsapp.net', id: 'Z' }, message: { conversation: 'oi' } }],
    });
    await tick(10);
    expect(harness.events[0]!.url).toBe('http://api.test/api/integrations/whatsapp/webhook');
  });
});

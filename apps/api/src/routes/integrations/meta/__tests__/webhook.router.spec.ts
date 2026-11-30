import express from 'express';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ enqueue: vi.fn(async (events: unknown[]) => events.length) }));

vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../services/integrations/meta/webhook/store', () => ({ enqueueMetaWebhookEvents: m.enqueue }));

import { configureSecurityMiddleware } from '../../../../app/security';
import { metaWebhookRouter } from '../webhook.router';

const SECRET = 'meta-app-secret';

const buildApp = () => {
  const app = express();
  // Mesmo pipeline do servidor: o corpo bruto de /api/webhooks/meta é guardado em app/security.ts.
  configureSecurityMiddleware(app, {
    corsOptions: {},
    nodeEnv: 'test',
    requestLogger: (_req, _res, next) => next(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  });
  app.use('/api/webhooks/meta', metaWebhookRouter);
  return app;
};

const sign = (body: string | Buffer) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

const post = (body: string, signature: string | null) => {
  const req = request(buildApp()).post('/api/webhooks/meta').set('content-type', 'application/json');
  if (signature !== null) req.set('x-hub-signature-256', signature);
  return req.send(body);
};

const pageBatch = {
  object: 'page',
  entry: [
    {
      id: 'page-1',
      time: 1764500000000,
      messaging: [
        { sender: { id: 'psid-1' }, recipient: { id: 'page-1' }, timestamp: 1764500000000, message: { mid: 'm1', text: 'oi' } },
        { sender: { id: 'psid-1' }, recipient: { id: 'page-1' }, timestamp: 1764500001000, read: { watermark: 1764500001000 } },
      ],
      standby: [{ sender: { id: 'psid-2' }, recipient: { id: 'page-1' }, timestamp: 1764500002000, message: { mid: 'm2', text: 'x' } }],
      changes: [{ field: 'leadgen', value: { leadgen_id: 'lg-1', form_id: 'f-1', page_id: 'page-1', created_time: 1764500003 } }],
    },
  ],
};

beforeEach(() => {
  vi.stubEnv('META_APP_ID', 'app-1');
  vi.stubEnv('META_APP_SECRET', SECRET);
  vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', 'verify-me');
  m.enqueue.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/webhooks/meta (desafio)', () => {
  it('devolve hub.challenge quando o token confere', async () => {
    const res = await request(buildApp())
      .get('/api/webhooks/meta')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '12345' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('12345');
  });

  it('responde 403 com token errado ou sem token configurado', async () => {
    const wrong = await request(buildApp())
      .get('/api/webhooks/meta')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' });
    expect(wrong.status).toBe(403);

    vi.stubEnv('META_WEBHOOK_VERIFY_TOKEN', '');
    const unconfigured = await request(buildApp())
      .get('/api/webhooks/meta')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' });
    expect(unconfigured.status).toBe(403);
  });
});

describe('POST /api/webhooks/meta', () => {
  it('assinatura válida: explode o lote, grava e responde 200 sem processar', async () => {
    const body = JSON.stringify(pageBatch);
    const res = await post(body, sign(body));
    expect(res.status).toBe(200);
    expect(m.enqueue).toHaveBeenCalledTimes(1);
    const events = m.enqueue.mock.calls[0]![0] as Array<{ field: string; assetId: string }>;
    expect(events.map((event) => event.field)).toEqual(['messaging', 'messaging', 'standby', 'leadgen']);
    expect(events.every((event) => event.assetId === 'page-1')).toBe(true);
  });

  it('assinatura inválida ou ausente → 401 e nada gravado', async () => {
    const body = JSON.stringify(pageBatch);
    expect((await post(body, sign(`${body} `))).status).toBe(401);
    expect((await post(body, 'sha256=abc')).status).toBe(401);
    expect((await post(body, null)).status).toBe(401);
    expect(m.enqueue).not.toHaveBeenCalled();
  });

  it('confere a assinatura sobre os bytes recebidos (unicode escapado), não sobre o JSON re-serializado', async () => {
    // A Meta envia "é" como é: o HMAC é dos bytes escapados.
    const escaped =
      '{"object":"page","entry":[{"id":"page-1","time":1764500000000,"messaging":[{"sender":{"id":"psid-1"},"recipient":{"id":"page-1"},"timestamp":1764500000000,"message":{"mid":"m-u","text":"ol\\u00e1 Jos\\u00e9 \\ud83d\\ude00"}}]}]}';
    const ok = await post(escaped, sign(escaped));
    expect(ok.status).toBe(200);
    const events = m.enqueue.mock.calls[0]![0] as Array<{ payload: { event: { message: { text: string } } } }>;
    expect(events[0]!.payload.event.message.text).toBe('olá José 😀');

    const reserialized = JSON.stringify(JSON.parse(escaped));
    expect(reserialized).not.toBe(escaped);
    const mismatch = await post(escaped, sign(reserialized));
    expect(mismatch.status).toBe(401);
  });

  it('503 quando a integração não está configurada', async () => {
    vi.stubEnv('META_APP_SECRET', '');
    const body = JSON.stringify(pageBatch);
    const res = await post(body, sign(body));
    expect(res.status).toBe(503);
    expect(m.enqueue).not.toHaveBeenCalled();
  });

  it('objeto que não é page/instagram: 200 sem gravar', async () => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'x', changes: [] }] });
    const res = await post(body, sign(body));
    expect(res.status).toBe(200);
    expect(m.enqueue).not.toHaveBeenCalled();
  });

  it('falha ao gravar → 500 (a Meta reenvia)', async () => {
    m.enqueue.mockRejectedValueOnce(new Error('db down'));
    const body = JSON.stringify(pageBatch);
    const res = await post(body, sign(body));
    expect(res.status).toBe(500);
  });
});

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { refreshWhatsAppEnv } from '../../../../config/whatsapp';
import { configureSecurityMiddleware } from '../../../../app/security';
import { createWhatsAppWebhookController } from '../webhook-controller';

/**
 * Rate limit do webhook do broker: requisição autenticada (chave + HMAC) não cai no limite apertado de 60/10 s por IP
 * nem no limiter global de /api; a não autenticada continua limitada.
 */

const API_KEY = 'rate-limit-api-key';
const SECRET = 'rate-limit-hmac-secret';
const ENV_KEYS = [
  'WHATSAPP_WEBHOOK_API_KEY',
  'WHATSAPP_WEBHOOK_HMAC_SECRET',
  'WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE',
  'WHATSAPP_WEBHOOK_AUTHENTICATED_RATE_LIMIT_MAX',
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const BODY = JSON.stringify([]);
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex');

const silentConfig = { logWebhookEvent: vi.fn(), trackWebhookRejection: vi.fn() };

const buildRouteApp = () => {
  const controller = createWhatsAppWebhookController({
    logWebhookEvent: silentConfig.logWebhookEvent,
    trackWebhookRejection: silentConfig.trackWebhookRejection,
  });
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  const ok: RequestHandler = (_req, res) => {
    res.status(204).end();
  };
  app.post('/api/integrations/whatsapp/webhook', controller.webhookRateLimiter, controller.verifyWhatsAppWebhookRequest, ok);
  return app;
};

const post = (app: express.Express, headers: Record<string, string>) =>
  request(app).post('/api/integrations/whatsapp/webhook').set('content-type', 'application/json').set(headers).send(BODY);

const authenticated = { 'x-api-key': API_KEY, 'x-webhook-signature': sign(BODY) };

beforeEach(() => {
  process.env.WHATSAPP_WEBHOOK_API_KEY = API_KEY;
  process.env.WHATSAPP_WEBHOOK_HMAC_SECRET = SECRET;
  process.env.WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE = 'true';
  delete process.env.WHATSAPP_WEBHOOK_AUTHENTICATED_RATE_LIMIT_MAX;
  refreshWhatsAppEnv();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  refreshWhatsAppEnv();
});

describe('rate limit do webhook do broker', () => {
  it('não autenticado continua limitado a 60 requisições em 10 s por IP', async () => {
    const app = buildRouteApp();
    for (let index = 0; index < 60; index += 1) {
      const response = await post(app, { 'x-api-key': 'wrong-key' });
      expect(response.status).toBe(401);
    }
    expect((await post(app, { 'x-api-key': 'wrong-key' })).status).toBe(429);
    // Chave certa com assinatura inválida também não é "autenticado".
    expect((await post(app, { 'x-api-key': API_KEY, 'x-webhook-signature': 'f'.repeat(64) })).status).toBe(429);
    // O broker autenticado não é afetado pelo limite esgotado por requisições sem credencial.
    expect((await post(app, authenticated)).status).toBe(204);
  });

  it('chave + HMAC válidos passam do limite apertado (spool reenviado no boot)', async () => {
    const app = buildRouteApp();
    for (let index = 0; index < 150; index += 1) {
      const response = await post(app, authenticated);
      expect(response.status).toBe(204);
    }
  });

  it('o broker autenticado ainda tem um teto (configurável) contra um broker descontrolado', async () => {
    process.env.WHATSAPP_WEBHOOK_AUTHENTICATED_RATE_LIMIT_MAX = '3';
    const app = buildRouteApp();
    for (let index = 0; index < 3; index += 1) {
      expect((await post(app, authenticated)).status).toBe(204);
    }
    expect((await post(app, authenticated)).status).toBe(429);
  });

  it('limiter global de /api (produção) não conta o webhook autenticado; o resto continua contando', async () => {
    const app = express();
    configureSecurityMiddleware(app, {
      corsOptions: {},
      nodeEnv: 'production',
      requestLogger: (_req, _res, next) => next(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      rateLimitConfig: { windowMs: 60_000, maxRequests: 2 },
    });
    const controller = createWhatsAppWebhookController({
      logWebhookEvent: silentConfig.logWebhookEvent,
      trackWebhookRejection: silentConfig.trackWebhookRejection,
    });
    app.post('/api/integrations/whatsapp/webhook', controller.webhookRateLimiter, controller.verifyWhatsAppWebhookRequest, (_req, res) => {
      res.status(204).end();
    });
    app.get('/api/ping', (_req, res) => {
      res.json({ ok: true });
    });

    for (let index = 0; index < 5; index += 1) {
      expect((await post(app, authenticated)).status).toBe(204);
    }
    expect((await post(app, { 'x-api-key': 'wrong-key' })).status).toBe(401);
    expect((await post(app, { 'x-api-key': 'wrong-key' })).status).toBe(401);
    expect((await post(app, { 'x-api-key': 'wrong-key' })).status).toBe(429);
    expect((await request(app).get('/api/ping')).status).toBe(429);
  });
});

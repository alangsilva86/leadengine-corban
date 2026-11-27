import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { computeBackoffMs, isRetryableStatus, WebhookDispatcher, type WebhookEvent } from '../src/webhook/dispatcher.js';
import { signWebhookBody } from '../src/webhook/sign.js';
import { silentLogger } from './helpers.js';

const WEBHOOK_KEY = 'webhook-key';
const SECRET = 'segredo-hmac';

const event = (instanceId: string, n: number): WebhookEvent => ({
  event: 'WHATSAPP_MESSAGES_UPSERT',
  instanceId,
  tenantId: 'tenant-1',
  payload: { type: 'notify', messages: [{ key: { id: `m${n}` }, text: 'olá ✓ ção' }], timestamp: 1 },
});

/**
 * Réplica fiel do caminho de verificação da API:
 * - apps/api/src/app/security.ts: express.raw({ type: '*\/*', limit: '1mb' }) + rawBody = Buffer recebido;
 * - apps/api/src/features/whatsapp-inbound/routes/webhook-controller.ts (createVerifyWhatsAppWebhookRequest):
 *   x-api-key em tempo constante; assinatura = header sem `sha256=`, 64 hex, HMAC-SHA256(secret, rawBody)
 *   comparado com timingSafeEqual.
 */
const startFakeApi = async (handler?: (req: Request, res: Response) => void) => {
  const received: { body: unknown; headers: Request['headers'] }[] = [];
  const app = express();
  app.post(
    '/api/integrations/whatsapp/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    (req: Request & { rawBody?: Buffer }, res: Response, next: NextFunction) => {
      req.rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      req.body = JSON.parse(req.rawBody.toString('utf8').trim());
      next();
    },
    (req: Request & { rawBody?: Buffer }, res: Response, next: NextFunction) => {
      const provided = req.header('x-webhook-token') ?? req.header('x-api-key') ?? '';
      const expected = Buffer.from(WEBHOOK_KEY);
      const actual = Buffer.from(provided);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        res.status(401).end();
        return;
      }
      const signature = (req.header('x-webhook-signature') ?? '').replace(/^sha256=/i, '');
      if (!signature || !/^[a-f0-9]{64}$/i.test(signature) || !req.rawBody) {
        res.status(401).json({ ok: false, code: 'INVALID_SIGNATURE' });
        return;
      }
      const signedBody = createHmac('sha256', SECRET).update(req.rawBody).digest();
      if (!timingSafeEqual(signedBody, Buffer.from(signature, 'hex'))) {
        res.status(401).json({ ok: false, code: 'INVALID_SIGNATURE' });
        return;
      }
      next();
    },
    (req: Request, res: Response) => {
      received.push({ body: req.body, headers: req.headers });
      if (handler) handler(req, res);
      else res.status(204).end();
    },
  );
  const server: Server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/integrations/whatsapp/webhook`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe('assinatura HMAC', () => {
  it('formato sha256=<hex> sobre os bytes exatos', () => {
    const body = JSON.stringify({ a: 'ção' });
    const signature = signWebhookBody(SECRET, body);
    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(signature).toBe(`sha256=${createHmac('sha256', SECRET).update(Buffer.from(body, 'utf8')).digest('hex')}`);
  });

  it('é aceita pela verificação da API (réplica) e chave/segredo errados dão 401 sem retry', async () => {
    const api = await startFakeApi();
    try {
      const dispatcher = new WebhookDispatcher({ apiKey: WEBHOOK_KEY, hmacSecret: SECRET, logger: silentLogger });
      dispatcher.enqueue(event('inst', 1), api.url);
      expect(await dispatcher.flush(5_000)).toBe(true);
      expect(api.received).toHaveLength(1);
      expect(api.received[0]!.body).toEqual(event('inst', 1));
      expect(api.received[0]!.headers['content-type']).toBe('application/json');

      const fetchSpy = vi.fn(fetch);
      const wrongSecret = new WebhookDispatcher({
        apiKey: WEBHOOK_KEY,
        hmacSecret: 'outro-segredo',
        logger: silentLogger,
        fetchImpl: fetchSpy,
      });
      wrongSecret.enqueue(event('inst', 2), api.url);
      expect(await wrongSecret.flush(5_000)).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1); // 401 não é retentado
      expect(api.received).toHaveLength(1);
    } finally {
      await api.close();
    }
  });
});

describe('política de retry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('backoff exponencial com teto de 60s', () => {
    const noJitter = () => 0;
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => computeBackoffMs(attempt, undefined, noJitter))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
    ]);
    expect(computeBackoffMs(1, undefined, () => 1)).toBe(1_200);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(401)).toBe(false);
    expect(isRetryableStatus(403)).toBe(false);
    expect(isRetryableStatus(400)).toBe(false);
  });

  it('retenta 5xx/429/erro de rede com backoff (timers falsos) e desiste após 10 tentativas (~4 min)', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
    const dispatcher = new WebhookDispatcher({
      apiKey: 'k',
      hmacSecret: null,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      random: () => 0,
    });
    dispatcher.enqueue(event('inst', 1), 'http://api/webhook');

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // +1s
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // +2s
    await vi.advanceTimersByTimeAsync(4_000 + 8_000 + 16_000);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(dispatcher.pending()).toBe(1); // ainda dentro da janela: uma API reiniciando em 1 min não perde nada
    await vi.advanceTimersByTimeAsync(32_000 + 60_000 + 60_000 + 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(10);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchImpl).toHaveBeenCalledTimes(10);
    expect(dispatcher.pending()).toBe(0);
  });

  it('honra Retry-After e recupera após erro de rede', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '5' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const dispatcher = new WebhookDispatcher({
      apiKey: 'k',
      hmacSecret: null,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      random: () => 0,
    });
    dispatcher.enqueue(event('inst', 1), 'http://api/webhook');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000); // após erro de rede: 1s
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999); // Retry-After: 5 (> backoff de 2s)
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(dispatcher.pending()).toBe(0);
  });

  it('mantém a ordem por instância mesmo com retry, e instâncias não se bloqueiam', async () => {
    vi.useFakeTimers();
    const delivered: string[] = [];
    let failFirst = true;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as WebhookEvent;
      const id = `${body.instanceId}:${(body.payload.messages as { key: { id: string } }[])[0]!.key.id}`;
      if (id === 'a:m1' && failFirst) {
        failFirst = false;
        return new Response(null, { status: 500 });
      }
      delivered.push(id);
      return new Response(null, { status: 204 });
    });
    const dispatcher = new WebhookDispatcher({
      apiKey: 'k',
      hmacSecret: null,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      random: () => 0,
    });
    dispatcher.enqueue(event('a', 1), 'http://api/webhook');
    dispatcher.enqueue(event('a', 2), 'http://api/webhook');
    dispatcher.enqueue(event('b', 1), 'http://api/webhook');
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual(['b:m1']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered).toEqual(['b:m1', 'a:m1', 'a:m2']);
  });

  it('fila cheia descarta o mais antigo AINDA NÃO enviado, nunca o que está em entrega', async () => {
    let release: () => void = () => undefined;
    const delivered: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as WebhookEvent;
      const id = (body.payload.messages as { key: { id: string } }[])[0]!.key.id;
      if (id === 'm1') await new Promise<void>((resolve) => (release = resolve));
      delivered.push(id);
      return new Response(null, { status: 204 });
    });
    const dispatcher = new WebhookDispatcher({
      apiKey: 'k',
      hmacSecret: null,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxQueuePerInstance: 2,
    });
    dispatcher.enqueue(event('a', 1), 'http://api/webhook'); // em entrega
    await new Promise((resolve) => setImmediate(resolve));
    dispatcher.enqueue(event('a', 2), 'http://api/webhook');
    dispatcher.enqueue(event('a', 3), 'http://api/webhook');
    dispatcher.enqueue(event('a', 4), 'http://api/webhook'); // cheia: descarta m2
    expect(dispatcher.pending()).toBe(3);
    release();
    await dispatcher.flush(1_000);
    expect(delivered).toEqual(['m1', 'm3', 'm4']);
  });

  it('spool: o encerramento grava os pendentes (mesmos bytes, mesma ordem) e o boot reenvia antes dos novos', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wa-spool-'));
    const file = path.join(dir, 'webhook-spool.json');
    try {
      const failing = vi.fn(async () => new Response(null, { status: 503 }));
      const before = new WebhookDispatcher({
        apiKey: 'k',
        hmacSecret: SECRET,
        logger: silentLogger,
        fetchImpl: failing as unknown as typeof fetch,
        sleep: () => new Promise(() => undefined), // API fora: fica esperando o backoff
      });
      before.enqueue(event('a', 1), 'http://api/webhook');
      before.enqueue(event('a', 2), 'http://api/webhook');
      before.enqueue(event('b', 1), 'http://api/other');
      await new Promise((resolve) => setImmediate(resolve));
      const sentBodies = failing.mock.calls.map((call) => String((call as unknown as [string, RequestInit])[1].body));
      expect(before.spoolTo(file)).toBe(3);
      before.enqueue(event('a', 9), 'http://api/webhook'); // depois do spool: descartado
      expect(before.snapshot()).toHaveLength(3);

      const received: { url: string; body: string; signature: string | null }[] = [];
      const ok = vi.fn(async (url: string, init: RequestInit) => {
        received.push({ url, body: String(init.body), signature: new Headers(init.headers).get('x-webhook-signature') });
        return new Response(null, { status: 204 });
      });
      const after = new WebhookDispatcher({ apiKey: 'k', hmacSecret: SECRET, logger: silentLogger, fetchImpl: ok as unknown as typeof fetch });
      expect(after.restoreFrom(file)).toBe(3);
      after.enqueue(event('a', 3), 'http://api/webhook');
      await after.flush(1_000);

      const idsFor = (instanceId: string) =>
        received
          .map((entry) => JSON.parse(entry.body) as WebhookEvent)
          .filter((body) => body.instanceId === instanceId)
          .map((body) => (body.payload.messages as { key: { id: string } }[])[0]!.key.id);
      expect(idsFor('a')).toEqual(['m1', 'm2', 'm3']);
      expect(idsFor('b')).toEqual(['m1']);
      expect(received.find((entry) => entry.url === 'http://api/other')).toBeDefined();
      // Mesmos bytes e assinatura válida sobre eles.
      expect(received.map((entry) => entry.body)).toContain(sentBodies[0]);
      for (const entry of received) expect(entry.signature).toBe(signWebhookBody(SECRET, entry.body));
      expect(await readdir(dir)).toEqual([]); // spool consumido

      // Nada pendente: nenhum arquivo; spool ilegível vai para quarentena sem derrubar o boot.
      expect(after.spoolTo(file)).toBe(0);
      expect(await readdir(dir)).toEqual([]);
      await writeFile(file, '{quebrado');
      const third = new WebhookDispatcher({ apiKey: 'k', hmacSecret: null, logger: silentLogger, fetchImpl: ok as unknown as typeof fetch });
      expect(third.restoreFrom(file)).toBe(0);
      expect((await readdir(dir)).some((name) => name.startsWith('webhook-spool.json.corrupt-'))).toBe(true);
      expect(third.restoreFrom(path.join(dir, 'nao-existe.json'))).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('sem URL o evento é descartado (sem fetch)', () => {
    const fetchImpl = vi.fn();
    const dispatcher = new WebhookDispatcher({
      apiKey: 'k',
      hmacSecret: null,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    dispatcher.enqueue(event('a', 1), null);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(dispatcher.pending()).toBe(0);
  });
});

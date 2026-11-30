import express, { type RequestHandler } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from '../../services/integrations/margens/__tests__/fake-prisma';
import {
  consent,
  contacts,
  handoffEvent,
  marginUpdatedEvent,
  NOW,
  phone,
  PHONE_A,
  PHONE_B,
  suppressedEvent,
  TEST_ENCRYPTION_KEY,
  vinculo,
} from '../../services/integrations/margens/__tests__/fixtures';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../lib/socket-registry', () => ({ emitToTenant: vi.fn(), emitToTicket: vi.fn(), emitToUser: vi.fn() }));

import { configureSecurityMiddleware } from '../../app/security';
import { logger } from '../../config/logger';
import { errorHandler } from '../../middleware/error-handler';
import { MARGENS_RATE_LIMITS } from '../../middleware/margens-signature';
import {
  HEADER_KEY_ID,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  MARGENS_EVENTS_PATH,
  MARGENS_FEEDBACK_PATH,
  MARGENS_PING_PATH,
} from '../../services/integrations/margens/contract';
import { createMargensCredential, revokeMargensCredential } from '../../services/integrations/margens/credentials';
import { INTEGRATION_CREDENTIALS_KEY_ENV } from '../../services/integrations/margens/secret-box';
import { signMargensRequest } from '../../services/integrations/margens/signature';
import { setLeadStage } from '../../services/leads/lead-stage-service';
import { contactVinculosRouter } from '../contact-vinculos';
import { createMargensIntegrationRouter, margensCredentialsRouter } from '../integrations/margens';
import { leadsRouter } from '../leads';
import { outreachRouter } from '../outreach';

type Role = 'ADMIN' | 'SUPERVISOR' | 'AGENT';
type Session = { role?: Role; tenantId?: string; production?: { maxRequests: number } };

const openServers: http.Server[] = [];

/**
 * Sobe o app numa porta que NENHUM outro arquivo de teste consegue usar. A suíte roda arquivos em paralelo e muitos
 * usam `request(app)`, que escuta em "::" e conecta em 127.0.0.1: se outro arquivo tiver a mesma porta só em
 * 127.0.0.1, a conexão cai no servidor errado (404 ou "socket hang up" intermitentes). Aqui o mesmo app escuta nos
 * dois endereços da mesma porta — então este arquivo nem recebe requisição alheia nem perde as suas.
 */
const listenIsolated = async (app: express.Express): Promise<http.Server> => {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const wildcard = http.createServer(app);
    await new Promise<void>((resolve) => wildcard.listen(0, resolve));
    const { port } = wildcard.address() as AddressInfo;
    const loopback = http.createServer(app);
    const bound = await new Promise<boolean>((resolve) => {
      loopback.once('error', () => resolve(false));
      loopback.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (bound) {
      openServers.push(wildcard, loopback);
      return loopback;
    }
    await new Promise((resolve) => wildcard.close(resolve));
  }
  throw new Error('Não foi possível reservar uma porta para o servidor de teste.');
};

/** App montado como em produção: parser de corpo bruto de app/security.ts antes do express.json. */
const buildApp = async ({ role = 'ADMIN', tenantId = 't1', production }: Session = {}): Promise<http.Server> => {
  const app = express();
  configureSecurityMiddleware(app, {
    corsOptions: {},
    // Em produção o limiter global de /api fica ligado.
    nodeEnv: production ? 'production' : 'test',
    requestLogger: (_req, _res, next) => next(),
    logger: logger as never,
    ...(production ? { rateLimitConfig: { windowMs: 60_000, maxRequests: production.maxRequests } } : {}),
  });
  const withUser: RequestHandler = (req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = {
      id: `user-${tenantId}`,
      tenantId,
      email: 'u@exemplo.com',
      name: 'Ana',
      role,
      isActive: true,
      permissions: [],
    };
    next();
  };
  app.use('/api/integrations/margens/credentials', withUser, margensCredentialsRouter);
  app.use('/api/integrations/margens', createMargensIntegrationRouter());
  app.use('/api/contacts', withUser, contactVinculosRouter);
  app.use('/api/leads', withUser, leadsRouter);
  app.use('/api/outreach', withUser, outreachRouter);
  app.use(errorHandler as unknown as express.ErrorRequestHandler);
  return listenIsolated(app);
};

const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

type Credential = { keyId: string; secret: string; id: string };

const createCredential = async (tenantId = 't1'): Promise<Credential> => {
  const { credential, secret } = await createMargensCredential({ tenantId, label: `Margens ${tenantId}`, createdById: 'user-1' });
  return { keyId: credential.keyId, secret, id: credential.id };
};

type SignedOptions = {
  method?: 'GET' | 'POST';
  path: string;
  body?: unknown;
  /** Corpo de fato enviado (para simular adulteração depois da assinatura). */
  sentBody?: string;
  timestamp?: number;
  secret?: string;
  keyId?: string;
};

const nowSeconds = () => Math.floor(NOW.getTime() / 1000);

const signed = (server: http.Server, credential: Credential, options: SignedOptions) => {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const raw = options.body === undefined ? '' : typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  const timestamp = String(options.timestamp ?? nowSeconds());
  const signature = signMargensRequest(options.secret ?? credential.secret, { timestamp, method, pathWithQuery: options.path, rawBody: raw });
  const base = method === 'GET' ? request(server).get(options.path) : request(server).post(options.path);
  const withHeaders = base
    .set(HEADER_KEY_ID, options.keyId ?? credential.keyId)
    .set(HEADER_TIMESTAMP, timestamp)
    .set(HEADER_SIGNATURE, signature);
  return method === 'GET' ? withHeaders : withHeaders.set('content-type', 'application/json').send(options.sentBody ?? raw);
};

const UNAUTHORIZED = { success: false, error: { code: 'UNAUTHORIZED', message: 'Não autorizado.' } };

let db: FakeDb;
const originalKey = process.env[INTEGRATION_CREDENTIALS_KEY_ENV];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  process.env[INTEGRATION_CREDENTIALS_KEY_ENV] = TEST_ENCRYPTION_KEY;
  db = seed();
});
afterEach(async () => {
  vi.useRealTimers();
  if (originalKey === undefined) delete process.env[INTEGRATION_CREDENTIALS_KEY_ENV];
  else process.env[INTEGRATION_CREDENTIALS_KEY_ENV] = originalKey;
  await Promise.all(openServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('assinatura das rotas do Margens', () => {
  it('assinatura válida: GET /ping responde a versão do contrato e a hora do servidor, e marca o uso da chave', async () => {
    const credential = await createCredential();
    const response = await signed(await buildApp(), credential, { path: MARGENS_PING_PATH });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, contractVersion: 1, serverTime: NOW.toISOString() });
    await vi.waitFor(() => expect(db.credentials[0]!.lastUsedAt).toEqual(NOW));
  });

  it('a query faz parte do que é assinado', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    const path = `${MARGENS_PING_PATH}?probe=1`;
    expect((await signed(server, credential, { path })).status).toBe(200);
    const signedForOtherPath = signMargensRequest(credential.secret, { timestamp: String(nowSeconds()), method: 'GET', pathWithQuery: MARGENS_PING_PATH, rawBody: '' });
    const response = await request(server).get(path).set(HEADER_KEY_ID, credential.keyId).set(HEADER_TIMESTAMP, String(nowSeconds())).set(HEADER_SIGNATURE, signedForOtherPath);
    expect(response.status).toBe(401);
  });

  it('corpo adulterado depois de assinado → 401 e nada é aplicado', async () => {
    const credential = await createCredential();
    const body = { events: [handoffEvent()] };
    const tampered = JSON.stringify({ events: [handoffEvent({ consent: consent() })] });
    const response = await signed(await buildApp(), credential, { path: MARGENS_EVENTS_PATH, body, sentBody: tampered });
    expect(response.status).toBe(401);
    expect(response.body).toEqual(UNAUTHORIZED);
    // Até um espaço a mais invalida: a assinatura cobre os bytes como enviados.
    const spaced = await signed(await buildApp(), credential, { path: MARGENS_EVENTS_PATH, body, sentBody: `${JSON.stringify(body)} ` });
    expect(spaced.status).toBe(401);
    expect(db.contacts).toEqual([]);
    expect(db.processedEvents).toEqual([]);
  });

  it('relógio fora da tolerância de 300 s (para trás ou para frente) → 401; no limite passa', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    for (const offset of [-301, 301, -86_400]) {
      const response = await signed(server, credential, { path: MARGENS_PING_PATH, timestamp: nowSeconds() + offset });
      expect(response.status).toBe(401);
      expect(response.body).toEqual(UNAUTHORIZED);
    }
    for (const offset of [-300, 300]) {
      expect((await signed(server, credential, { path: MARGENS_PING_PATH, timestamp: nowSeconds() + offset })).status).toBe(200);
    }
  });

  it('chave revogada, desconhecida, de tenant inativo ou cabeçalho ausente → o MESMO 401, sem dizer o motivo', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(200);

    await revokeMargensCredential({ tenantId: 't1', credentialId: credential.id, revokedById: 'user-1' });
    const revoked = await signed(server, credential, { path: MARGENS_PING_PATH });

    const unknown = await signed(server, credential, { path: MARGENS_PING_PATH, keyId: 'mgk_000000000000000000000000' });

    const inactive = await createCredential('t2');
    db.tenants.find((tenant) => tenant.id === 't2')!.isActive = false;
    const inactiveTenant = await signed(server, inactive, { path: MARGENS_PING_PATH });

    const missing = await request(server).get(MARGENS_PING_PATH);
    const noSignature = await request(server).get(MARGENS_PING_PATH).set(HEADER_KEY_ID, inactive.keyId).set(HEADER_TIMESTAMP, String(nowSeconds()));
    const bearer = await request(server).get(MARGENS_PING_PATH).set('authorization', 'Bearer qualquer-coisa');

    for (const response of [revoked, unknown, inactiveTenant, missing, noSignature, bearer]) {
      expect(response.status).toBe(401);
      expect(response.body).toEqual(UNAUTHORIZED);
    }
  });

  it('tenant de outra chave: o keyId de um tenant com o segredo de outro não passa', async () => {
    const one = await createCredential('t1');
    const two = await createCredential('t2');
    const server = await buildApp();
    const body = { events: [handoffEvent()] };
    const crossed = await signed(server, one, { path: MARGENS_EVENTS_PATH, body, secret: two.secret });
    expect(crossed.status).toBe(401);
    expect(crossed.body).toEqual(UNAUTHORIZED);
    expect(db.contacts).toEqual([]);
  });

  it('o tenant vem SEMPRE da chave: o que o corpo disser sobre tenant é ignorado', async () => {
    await createCredential('t1');
    const two = await createCredential('t2');
    const event = { ...handoffEvent(), tenantId: 't1' };
    const response = await signed(await buildApp(), two, { path: MARGENS_EVENTS_PATH, body: { tenantId: 't1', events: [event] } });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ results: [{ id: event.id, status: 'applied' }] });
    expect(db.contacts.map((row) => row.tenantId)).toEqual(['t2']);
    expect(db.vinculos.map((row) => row.tenantId)).toEqual(['t2']);
    expect(db.leads.map((row) => row.tenantId)).toEqual(['t2']);
    expect(db.processedEvents.map((row) => row.id)).toEqual([`margens:t2:${event.id}`]);
  });

  it('sem a chave do cofre no ambiente o recurso fica desligado: 503, igual para qualquer chamador', async () => {
    const credential = await createCredential();
    delete process.env[INTEGRATION_CREDENTIALS_KEY_ENV];
    const server = await buildApp();
    const valid = await signed(server, credential, { path: MARGENS_PING_PATH });
    const anonymous = await request(server).get(MARGENS_PING_PATH);
    for (const response of [valid, anonymous]) {
      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('INTEGRATION_NOT_CONFIGURED');
    }
  });

  it('segredo que não abre (chave do cofre trocada) é tratado como credencial inexistente', async () => {
    const credential = await createCredential();
    process.env[INTEGRATION_CREDENTIALS_KEY_ENV] = Buffer.alloc(32, 3).toString('base64');
    const response = await signed(await buildApp(), credential, { path: MARGENS_PING_PATH });
    expect(response.status).toBe(401);
    expect(response.body).toEqual(UNAUTHORIZED);
  });

  it('limite de taxa: sem assinatura válida, 60 por IP a cada 10 s; com assinatura válida não cai nesse limite', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    for (let index = 0; index < MARGENS_RATE_LIMITS.unauthenticatedMax; index += 1) {
      expect((await request(server).get(MARGENS_PING_PATH)).status).toBe(401);
    }
    const limited = await request(server).get(MARGENS_PING_PATH);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBe('10');
    // O mesmo IP, agora com assinatura válida, continua atendido (limite próprio, por credencial).
    for (let index = 0; index < MARGENS_RATE_LIMITS.unauthenticatedMax + 10; index += 1) {
      expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(200);
    }
  });
});

describe('o limite de taxa vem antes do banco', () => {
  const credentialReads = () => {
    const calls: string[] = [];
    const table = state.prisma.integrationCredential as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ['findUnique', 'findFirst', 'findMany']) {
      const original = table[method]!;
      table[method] = (...args: unknown[]) => {
        calls.push(method);
        return original(...args);
      };
    }
    return calls;
  };
  const forged = (server: http.Server, keyId: string) =>
    request(server)
      .get(MARGENS_PING_PATH)
      .set(HEADER_KEY_ID, keyId)
      .set(HEADER_TIMESTAMP, String(Math.floor(Date.now() / 1000)))
      .set(HEADER_SIGNATURE, `v1=${'0'.repeat(64)}`);

  it('enxurrada sem assinatura válida: no máximo 60 leituras de credencial por IP na janela, não uma por requisição', async () => {
    const server = await buildApp();
    const reads = credentialReads();
    const statuses: number[] = [];
    for (let index = 0; index < MARGENS_RATE_LIMITS.unauthenticatedMax + 40; index += 1) {
      // Cabeçalhos bem formados com identificador inventado: é o caso que custava uma leitura por requisição.
      statuses.push((await forged(server, `mgk_forjada_${String(index).padStart(6, '0')}`)).status);
    }
    expect(statuses.filter((status) => status === 401)).toHaveLength(MARGENS_RATE_LIMITS.unauthenticatedMax);
    expect(statuses.filter((status) => status === 429)).toHaveLength(40);
    expect(reads.filter((method) => method === 'findUnique')).toHaveLength(MARGENS_RATE_LIMITS.unauthenticatedMax);
    // Com o IP esgotado, a lista de identificadores ativos é lida UMA vez (fica em memória), e só ela.
    expect(reads.filter((method) => method === 'findMany')).toHaveLength(1);
  });

  it('IP esgotado: quem tem credencial ativa e assinatura válida continua atendido; quem insiste com assinatura errada num identificador real também esgota', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    for (let index = 0; index < MARGENS_RATE_LIMITS.unauthenticatedMax; index += 1) {
      expect((await request(server).get(MARGENS_PING_PATH)).status).toBe(401);
    }
    expect((await request(server).get(MARGENS_PING_PATH)).status).toBe(429);
    expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(200);

    const reads = credentialReads();
    for (let index = 0; index < MARGENS_RATE_LIMITS.unauthenticatedMax; index += 1) {
      expect((await forged(server, credential.keyId)).status).toBe(401);
    }
    expect((await forged(server, credential.keyId)).status).toBe(429);
    expect((await forged(server, credential.keyId)).status).toBe(429);
    expect(reads.filter((method) => method === 'findUnique')).toHaveLength(MARGENS_RATE_LIMITS.unauthenticatedMax);
  });
});

describe('limiter global de /api (produção)', () => {
  it('não conta as requisições do Margens com assinatura válida; as sem assinatura continuam contando', async () => {
    const credential = await createCredential();
    const server = await buildApp({ production: { maxRequests: 2 } });
    for (let index = 0; index < 6; index += 1) {
      expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(200);
    }
    expect((await request(server).get(MARGENS_PING_PATH)).status).toBe(401);
    expect((await request(server).get(MARGENS_PING_PATH)).status).toBe(401);
    const limited = await request(server).get(MARGENS_PING_PATH);
    expect(limited.status).toBe(429);
    // Esgotado por requisições sem credencial, o limite global não segura o Margens autenticado...
    expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(200);
    // ...mas as rotas de credenciais (sessão de usuário) seguem no limite normal da API.
    expect((await request(server).get('/api/integrations/margens/credentials')).status).toBe(429);
  });
});

describe('POST /api/integrations/margens/events', () => {
  it('aplica o lote e responde um resultado por evento, na ordem; reenvio volta como duplicate', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    const handoff = handoffEvent({ consent: consent() });
    const update = marginUpdatedEvent();
    const invalid = { ...handoffEvent(), version: 9 };
    const suppress = suppressedEvent({ reason: 'DECEASED' });
    const body = { events: [handoff, invalid, update, suppress] };

    const first = await signed(server, credential, { path: MARGENS_EVENTS_PATH, body });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      results: [
        { id: handoff.id, status: 'applied' },
        { id: invalid.id, status: 'rejected', code: 'UNSUPPORTED_VERSION' },
        { id: update.id, status: 'applied' },
        { id: suppress.id, status: 'applied' },
      ],
    });
    expect(db.contacts[0]).toMatchObject({ tenantId: 't1', isBlocked: true });
    expect(db.margins.map((row) => row.availableCents)).toEqual([80_000]);

    const again = await signed(server, credential, { path: MARGENS_EVENTS_PATH, body });
    expect(again.body.results.map((result: { status: string }) => result.status)).toEqual(['duplicate', 'rejected', 'duplicate', 'duplicate']);
    expect(db.contacts).toHaveLength(1);
    expect(db.vinculos).toHaveLength(1);
  });

  it('corpo fora do formato, JSON inválido ou mais de 100 eventos → 400 (nada é aplicado)', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    const tooMany = { events: Array.from({ length: 101 }, () => marginUpdatedEvent()) };
    for (const body of [{}, { events: [] }, { events: 'x' }, tooMany, '{"events": [', '[]']) {
      const response = await signed(server, credential, { path: MARGENS_EVENTS_PATH, body });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(db.processedEvents).toEqual([]);
  });

  it('erro inesperado em UM evento → 200 com `retry` só para ele; os demais saem com o próprio resultado', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    const handoff = handoffEvent();
    const other = handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', personKey: 'c'.repeat(64) }), contacts: contacts([phone(PHONE_B)]) });
    state.prisma.failNext('lead', 'create', new Error('banco indisponível'));

    const response = await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [handoff, other] } });
    // Autenticada e com envelope legível: nunca 5xx por causa de um evento.
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      results: [
        { id: handoff.id, status: 'retry' },
        { id: other.id, status: 'applied' },
      ],
    });
    // O evento em `retry` não deixou nada pela metade.
    expect(db.vinculos.map((row) => row.externalId)).toEqual(['vin_002']);
    expect(logger.error).toHaveBeenCalledWith('integrations.margens.event.failed', expect.objectContaining({ eventId: handoff.id }));

    // O emissor reenvia só ele.
    const retry = await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [handoff] } });
    expect(retry.status).toBe(200);
    expect(retry.body.results).toEqual([{ id: handoff.id, status: 'applied' }]);
  });
});

describe('credenciais (/api/integrations/margens/credentials)', () => {
  it('ADMIN cria e recebe keyId + segredo uma única vez; o banco guarda só o texto cifrado', async () => {
    const server = await buildApp();
    const created = await request(server).post('/api/integrations/margens/credentials').send({ label: '  Margens produção ' });
    expect(created.status).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const { keyId, secret, id } = created.body.data;
    expect(keyId).toMatch(/^mgk_[0-9a-f]{24}$/);
    expect(secret).toMatch(/^mgs_[\w-]{43}$/);
    expect(created.body.data).toMatchObject({ label: 'Margens produção', createdById: 'user-t1', active: true, revokedAt: null, lastUsedAt: null });

    expect(db.credentials).toHaveLength(1);
    expect(db.credentials[0]).toMatchObject({ tenantId: 't1', provider: 'margens', keyId, label: 'Margens produção', createdById: 'user-t1' });
    expect(db.credentials[0]!.secretCiphertext).toMatch(/^v1\./);
    expect(JSON.stringify(db.credentials)).not.toContain(secret);
    expect(JSON.stringify(db.credentials)).not.toContain(secret.slice(4));

    // A listagem nunca devolve o segredo (nem cifrado).
    const list = await request(server).get('/api/integrations/margens/credentials');
    expect(list.status).toBe(200);
    expect(list.body.data.items).toEqual([expect.objectContaining({ id, keyId, label: 'Margens produção', active: true })]);
    expect(JSON.stringify(list.body)).not.toMatch(/secret|mgs_|v1\./);

    // A credencial criada autentica de fato uma requisição assinada.
    const ping = await signed(server, { id, keyId, secret }, { path: MARGENS_PING_PATH });
    expect(ping.status).toBe(200);
    expect(vi.mocked(logger.info).mock.calls.flat().map((entry) => JSON.stringify(entry)).join(' ')).not.toContain(secret);
  });

  it('só ADMIN: SUPERVISOR e AGENT recebem 403 em criar, listar e revogar', async () => {
    const admin = await request(await buildApp()).post('/api/integrations/margens/credentials').send({ label: 'Margens' });
    for (const role of ['SUPERVISOR', 'AGENT'] as const) {
      const server = await buildApp({ role });
      expect((await request(server).post('/api/integrations/margens/credentials').send({ label: 'x' })).status).toBe(403);
      expect((await request(server).get('/api/integrations/margens/credentials')).status).toBe(403);
      expect((await request(server).delete(`/api/integrations/margens/credentials/${admin.body.data.id}`)).status).toBe(403);
    }
    expect(db.credentials).toHaveLength(1);
    expect(db.credentials[0]!.revokedAt).toBeNull();
  });

  it('revoga (idempotente), deixa de autenticar e não alcança credencial de outro tenant', async () => {
    const server = await buildApp();
    const created = await request(server).post('/api/integrations/margens/credentials').send({ label: 'Margens' });
    const credential = created.body.data as Credential;

    // ADMIN de outro tenant não vê nem revoga.
    const outsider = await buildApp({ tenantId: 't2' });
    expect((await request(outsider).get('/api/integrations/margens/credentials')).body.data.items).toEqual([]);
    expect((await request(outsider).delete(`/api/integrations/margens/credentials/${credential.id}`)).status).toBe(404);
    expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(200);

    const revoked = await request(server).delete(`/api/integrations/margens/credentials/${credential.id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data).toMatchObject({ id: credential.id, active: false, revokedAt: NOW.toISOString(), revokedById: 'user-t1' });
    expect(JSON.stringify(revoked.body)).not.toMatch(/secret|mgs_/);
    expect((await signed(server, credential, { path: MARGENS_PING_PATH })).status).toBe(401);

    const again = await request(server).delete(`/api/integrations/margens/credentials/${credential.id}`);
    expect(again.status).toBe(200);
    expect(again.body.data.revokedAt).toBe(NOW.toISOString());
  });

  it('valida o rótulo e responde 503 quando a chave do cofre não está configurada', async () => {
    const server = await buildApp();
    expect((await request(server).post('/api/integrations/margens/credentials').send({})).status).toBe(400);
    expect((await request(server).post('/api/integrations/margens/credentials').send({ label: 'ok', tenantId: 't2' })).status).toBe(400);
    delete process.env[INTEGRATION_CREDENTIALS_KEY_ENV];
    const response = await request(server).post('/api/integrations/margens/credentials').send({ label: 'Margens' });
    expect(response.status).toBe(503);
    expect(response.body.error).toMatchObject({ code: 'INTEGRATION_NOT_CONFIGURED', message: expect.stringContaining(INTEGRATION_CREDENTIALS_KEY_ENV) });
    expect(db.credentials).toEqual([]);
  });
});

describe('GET /api/contacts/:contactId/vinculos', () => {
  it('devolve vínculos e margens com observedAt e o estado de supressão, só do próprio tenant', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    await signed(server, credential, {
      path: MARGENS_EVENTS_PATH,
      body: { events: [handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) })] },
    });
    const contactId = db.contacts[0]!.id as string;

    const response = await request(server).get(`/api/contacts/${contactId}/vinculos`);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      contactId,
      suppressed: false,
      contact: { isBlocked: false, deceasedAt: null, suppressions: [] },
      items: [
        {
          source: 'margens',
          externalId: 'vin_001',
          convenio: { id: 'conv_go', name: 'Governo de Teste' },
          orgSeen: 'Secretaria de Teste',
          matricula: '000123',
          nameSeen: 'Pessoa Sintética Um',
          cpfMasked: '•••.111.222-••',
          situation: 'ATIVO',
          admissionDate: '2010-03-01',
          observedAt: '2026-11-24T12:00:00.000Z',
          handedOffAt: '2026-11-24T13:30:00.000Z',
          contacts: { source: 'Fonte Cadastral Teste', expiresAt: '2026-12-24T12:30:00.000Z', expiredAt: null, expired: false },
          suppression: { suppressed: false, reason: null, at: null },
          margins: [
            {
              product: 'PAYROLL_LOAN',
              totalCents: 150_000,
              reservedCents: 50_000,
              availableCents: 100_000,
              availability: 'AVAILABLE',
              referencePeriod: '2026-11',
              observedAt: '2026-11-24T12:00:00.000Z',
              sourceOrigin: 'https://portal.exemplo.gov.br',
            },
          ],
        },
      ],
    });
    // A chave interna da pessoa e a trilha com os números não saem na leitura.
    expect(JSON.stringify(response.body)).not.toMatch(/personKey|a{64}|5562991110001|metadata/);

    // Usuário de outro tenant: o contato não existe para ele.
    expect((await request(await buildApp({ tenantId: 't2' })).get(`/api/contacts/${contactId}/vinculos`)).status).toBe(404);
    expect((await request(server).get('/api/contacts/nao-e-id/vinculos')).status).toBe(400);

    await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [suppressedEvent({ reason: 'DECEASED' }, { occurredAt: '2026-11-24T13:40:00.000Z' })] } });
    const after = await request(server).get(`/api/contacts/${contactId}/vinculos`);
    expect(after.body.data).toMatchObject({
      suppressed: true,
      contact: { isBlocked: true, deceasedAt: '2026-11-24T13:40:00.000Z', suppressions: [expect.objectContaining({ reason: 'DECEASED', phoneLast4: '0001' })] },
      items: [expect.objectContaining({ suppression: { suppressed: true, reason: 'DECEASED', at: '2026-11-24T13:40:00.000Z' } })],
    });
  });

  it('contato sem vínculo devolve lista vazia', async () => {
    const contact = (await state.prisma.contact!.create({ data: { tenantId: 't1', fullName: 'Sem Vínculo' } })) as { id: string };
    const response = await request(await buildApp({ role: 'AGENT' })).get(`/api/contacts/${contact.id}/vinculos`);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ contactId: contact.id, suppressed: false, items: [] });
  });
});

describe('supressão por óbito não é removível pela API', () => {
  it('DELETE da entrada DECEASED → 409, para qualquer papel; e ninguém cria DECEASED à mão', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [handoffEvent(), suppressedEvent({ reason: 'DECEASED' })] } });
    expect(db.suppressions).toHaveLength(1);
    const entryId = db.suppressions[0]!.id as string;

    for (const role of ['ADMIN', 'SUPERVISOR'] as const) {
      const response = await request(await buildApp({ role })).delete(`/api/outreach/suppressions/${entryId}`);
      expect(response.status).toBe(409);
      expect(response.body.error).toMatchObject({ code: 'SUPPRESSION_NOT_REMOVABLE', details: { reason: 'DECEASED' } });
    }
    expect(db.suppressions).toHaveLength(1);

    const manual = await request(server).post('/api/outreach/suppressions').send({ phone: PHONE_B, reason: 'DECEASED' });
    expect(manual.status).toBe(400);
    const imported = await request(server).post('/api/outreach/suppressions/import?reason=DECEASED&source=lista').set('content-type', 'text/plain').send(PHONE_B);
    expect(imported.status).toBe(400);
    expect(db.suppressions).toHaveLength(1);

    // A consulta do número mostra o bloqueio.
    const check = await request(server).get('/api/outreach/suppressions').query({ phone: PHONE_A });
    expect(check.body.data).toMatchObject({ suppressed: true, entries: [expect.objectContaining({ reason: 'DECEASED' })] });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Etapa de retorno: fila que o Margens busca, pedido de nova leitura, negócio fechado
 * ---------------------------------------------------------------------------------------------- */

/** Encaminha um vínculo pelo caminho real (POST /events) e devolve o contato criado. */
const handOff = async (server: http.Server, credential: Credential, event: Record<string, unknown> = handoffEvent()) => {
  const response = await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [event] } });
  expect(response.body.results[0].status).toBe('applied');
  const tenantId = db.credentials.find((row) => row.keyId === credential.keyId)!.tenantId;
  const externalId = ((event.data as Record<string, unknown>).vinculo as Record<string, unknown>).vinculoId;
  const row = db.vinculos.find((candidate) => candidate.tenantId === tenantId && candidate.externalId === externalId)!;
  return { contactId: row.contactId as string, vinculoId: row.id as string };
};

describe('GET /api/integrations/margens/feedback', () => {
  it('devolve a fila do tenant da credencial no formato do contrato, com after e limit', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    const { contactId } = await handOff(server, credential);
    await setLeadStage({ tenantId: 't1', contactId, stage: 'contato', source: 'inbox' });
    vi.setSystemTime(new Date(NOW.getTime() + 1_000));
    await setLeadStage({ tenantId: 't1', contactId, stage: 'proposta', source: 'crm' });
    vi.setSystemTime(new Date(NOW.getTime() + 2_000));
    await setLeadStage({ tenantId: 't1', contactId, stage: 'ganho', source: 'crm' });
    vi.setSystemTime(NOW);

    const first = await signed(server, credential, { path: `${MARGENS_FEEDBACK_PATH}?limit=2` });
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toEqual({
      events: [
        {
          id: expect.any(String),
          seq: '1',
          type: 'lead.stage_changed',
          version: 1,
          occurredAt: NOW.toISOString(),
          data: { from: 'novo', to: 'contato', vinculoIds: ['vin_001'] },
        },
        expect.objectContaining({ seq: '2', type: 'lead.stage_changed', data: { from: 'contato', to: 'proposta', vinculoIds: ['vin_001'] } }),
      ],
      nextCursor: '2',
      hasMore: true,
    });

    const second = await signed(server, credential, { path: `${MARGENS_FEEDBACK_PATH}?after=2&limit=200` });
    expect(second.body.events.map((event: { seq: string; type: string }) => [event.seq, event.type])).toEqual([
      ['3', 'lead.stage_changed'],
      ['4', 'deal.won'],
    ]);
    expect(second.body).toMatchObject({ nextCursor: '4', hasMore: false });

    // Sem novidades: página vazia e o cursor recebido de volta. Sem `after`: desde o início.
    expect((await signed(server, credential, { path: `${MARGENS_FEEDBACK_PATH}?after=4` })).body).toEqual({ events: [], nextCursor: '4', hasMore: false });
    expect((await signed(server, credential, { path: MARGENS_FEEDBACK_PATH })).body.events).toHaveLength(4);
  });

  it('exige a assinatura do Margens (a query faz parte do que é assinado) e valida after/limit', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    expect((await request(server).get(MARGENS_FEEDBACK_PATH)).status).toBe(401);
    // Assinou sem a query e enviou com ela: 401.
    const timestamp = String(nowSeconds());
    const signature = signMargensRequest(credential.secret, { timestamp, method: 'GET', pathWithQuery: MARGENS_FEEDBACK_PATH, rawBody: '' });
    const tampered = await request(server)
      .get(`${MARGENS_FEEDBACK_PATH}?after=0`)
      .set(HEADER_KEY_ID, credential.keyId)
      .set(HEADER_TIMESTAMP, timestamp)
      .set(HEADER_SIGNATURE, signature);
    expect(tampered.status).toBe(401);

    for (const query of ['limit=0', 'limit=201', 'limit=abc', 'after=-1', 'after=abc', 'after=1&after=2']) {
      const response = await signed(server, credential, { path: `${MARGENS_FEEDBACK_PATH}?${query}` });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { maxLimit: 200 } });
    }
    expect((await signed(server, credential, { path: `${MARGENS_FEEDBACK_PATH}?limit=200` })).status).toBe(200);
  });

  it('isolamento entre tenants: cada credencial só lê a fila do próprio tenant, com cursor próprio', async () => {
    const one = await createCredential('t1');
    const two = await createCredential('t2');
    const server = await buildApp();
    const first = await handOff(server, one);
    const second = await handOff(server, two, handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_t2' }) }));
    await setLeadStage({ tenantId: 't1', contactId: first.contactId, stage: 'contato', source: 'inbox' });
    await setLeadStage({ tenantId: 't1', contactId: first.contactId, stage: 'proposta', source: 'inbox' });
    await setLeadStage({ tenantId: 't2', contactId: second.contactId, stage: 'qualificacao', source: 'inbox' });

    const fromOne = await signed(server, one, { path: MARGENS_FEEDBACK_PATH });
    const fromTwo = await signed(server, two, { path: MARGENS_FEEDBACK_PATH });

    expect(fromOne.body.events.map((event: { seq: string; data: { vinculoIds: string[] } }) => [event.seq, event.data.vinculoIds])).toEqual([
      ['1', ['vin_001']],
      ['2', ['vin_001']],
    ]);
    expect(fromTwo.body.events.map((event: { seq: string; data: { to: string; vinculoIds: string[] } }) => [event.seq, event.data.to, event.data.vinculoIds])).toEqual([
      ['1', 'qualificacao', ['vin_t2']],
    ]);
    // O cursor de um tenant não abre nada na fila do outro, e não existe parâmetro para escolher tenant.
    expect((await signed(server, two, { path: `${MARGENS_FEEDBACK_PATH}?after=1` })).body.events).toEqual([]);
    expect((await signed(server, two, { path: `${MARGENS_FEEDBACK_PATH}?tenantId=t1` })).body.events).toHaveLength(1);
    // Chave revogada deixa de ler.
    await revokeMargensCredential({ tenantId: 't1', credentialId: one.id, revokedById: 'user-1' });
    expect((await signed(server, one, { path: MARGENS_FEEDBACK_PATH })).status).toBe(401);
  });

  it('pedido de saída e denúncia registrados pelo operador entram na fila; o que veio do Margens não volta (sem eco)', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    await handOff(server, credential);
    await handOff(server, credential, handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', personKey: 'c'.repeat(64) }), contacts: contacts([phone(PHONE_B)]) }));

    // Supressão vinda do Margens para a pessoa 1: nada entra na fila.
    await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [suppressedEvent()] } });
    expect(db.feedbackEvents).toEqual([]);

    // Denúncia registrada pelo operador para a pessoa 2: entra, uma vez só.
    const complaint = await request(server).post('/api/outreach/suppressions').send({ phone: PHONE_B, reason: 'COMPLAINT' });
    expect(complaint.status).toBe(201);
    expect((await request(server).post('/api/outreach/suppressions').send({ phone: PHONE_B, reason: 'COMPLAINT' })).status).toBe(200);
    // Bloqueio manual não é pedido do titular: não entra.
    expect((await request(server).post('/api/outreach/suppressions').send({ phone: PHONE_B, reason: 'MANUAL' })).status).toBe(201);

    const feedback = await signed(server, credential, { path: MARGENS_FEEDBACK_PATH });
    expect(feedback.body.events.map((event: { type: string; data: unknown }) => [event.type, event.data])).toEqual([
      ['contact.opted_out', { reason: 'COMPLAINT', vinculoIds: ['vin_002'] }],
    ]);
  });
});

describe('POST /api/contacts/:contactId/vinculos/:vinculoId/refresh-request', () => {
  it('202 com requestedAt no envelope padrão; 409 se já houver pedido nas últimas 24 h; aparece e some na leitura dos vínculos', async () => {
    const credential = await createCredential();
    const server = await buildApp({ role: 'AGENT' });
    const { contactId, vinculoId } = await handOff(server, credential);
    const url = `/api/contacts/${contactId}/vinculos/${vinculoId}/refresh-request`;
    const read = async () => (await request(server).get(`/api/contacts/${contactId}/vinculos`)).body.data.items[0].refreshRequestedAt;
    expect(await read()).toBeNull();

    const accepted = await request(server).post(url).send({});
    expect(accepted.status).toBe(202);
    expect(accepted.body).toEqual({ success: true, data: { requestedAt: NOW.toISOString() } });
    expect(await read()).toBe(NOW.toISOString());

    vi.setSystemTime(new Date(NOW.getTime() + 60 * 60_000));
    const conflict = await request(server).post(url).send({});
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({
      success: false,
      error: {
        code: 'REFRESH_ALREADY_REQUESTED',
        message: expect.any(String),
        details: { requestedAt: NOW.toISOString(), retryAt: new Date(NOW.getTime() + 24 * 60 * 60_000).toISOString() },
      },
    });

    // O Margens busca o pedido: um evento só, do vínculo escolhido, com quem pediu.
    vi.setSystemTime(NOW);
    const feedback = await signed(server, credential, { path: MARGENS_FEEDBACK_PATH });
    expect(feedback.body.events).toEqual([
      expect.objectContaining({
        type: 'margin.refresh_requested',
        occurredAt: NOW.toISOString(),
        data: { requestedBy: { id: 'user-t1', displayName: 'Ana' }, vinculoIds: ['vin_001'] },
      }),
    ]);

    // Chega a leitura nova: o pedido é limpo e um novo passa a ser aceito.
    await signed(server, credential, { path: MARGENS_EVENTS_PATH, body: { events: [marginUpdatedEvent()] } });
    expect(await read()).toBeNull();
    expect((await request(server).post(url).send({})).status).toBe(202);
  });

  it('respeita o tenant e o contato: vínculo de outro tenant ou de outro contato → 404; id inválido → 400', async () => {
    const credential = await createCredential();
    const server = await buildApp();
    const { contactId, vinculoId } = await handOff(server, credential);
    const other = (await state.prisma.contact!.create({ data: { tenantId: 't1', fullName: 'Outro Contato' } })) as { id: string };

    expect((await request(await buildApp({ tenantId: 't2' })).post(`/api/contacts/${contactId}/vinculos/${vinculoId}/refresh-request`)).status).toBe(404);
    expect((await request(server).post(`/api/contacts/${other.id}/vinculos/${vinculoId}/refresh-request`)).status).toBe(404);
    expect((await request(server).post(`/api/contacts/${contactId}/vinculos/nao-existe/refresh-request`)).status).toBe(404);
    expect((await request(server).post(`/api/contacts/nao-e-id/vinculos/${vinculoId}/refresh-request`)).status).toBe(400);
    expect(db.vinculos[0]!.refreshRequestedAt).toBeNull();
    expect(db.feedbackEvents).toEqual([]);
  });
});

describe('PATCH /api/leads/:leadId/deal', () => {
  it('aceita o que o web envia hoje (reais, um campo por vez), grava em centavos e alimenta o deal.won', async () => {
    const credential = await createCredential();
    const server = await buildApp({ role: 'AGENT' });
    const { contactId } = await handOff(server, credential);
    const lead = db.leads[0]!;
    const url = `/api/leads/${lead.id}/deal`;

    // O hook do web (useUpdateDealFields) manda { [campo]: valor }, com dinheiro em reais.
    const first = await request(server).patch(url).send({ installmentValue: 456.78 });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true, data: { id: lead.id, dealInstallmentCents: 45_678, deal: { installmentValue: 456.78, netValue: null } } });
    expect((await request(server).patch(url).send({ netValue: 12345.67 })).status).toBe(200);
    expect((await request(server).patch(url).send({ term: 84 })).status).toBe(200);
    expect((await request(server).patch(url).send({ product: '  Empréstimo consignado ' })).status).toBe(200);
    const last = await request(server).patch(url).send({ bank: 'Banco Teste' });

    expect(lead).toMatchObject({ dealInstallmentCents: 45_678, dealReleasedCents: 1_234_567, dealTermMonths: 84, dealProduct: 'Empréstimo consignado', dealBank: 'Banco Teste' });
    // O web lê os valores de volta em customFields.deal, com os mesmos nomes e em reais.
    const deal = { installmentValue: 456.78, netValue: 12345.67, term: 84, product: 'Empréstimo consignado', bank: 'Banco Teste' };
    expect(last.body.data).toMatchObject({ deal, customFields: { deal } });
    expect(lead.customFields).toEqual({ deal });

    await setLeadStage({ tenantId: 't1', contactId, stage: 'ganho', source: 'inbox' });
    const feedback = await signed(server, credential, { path: MARGENS_FEEDBACK_PATH });
    expect(feedback.body.events.find((event: { type: string }) => event.type === 'deal.won').data).toEqual({
      product: 'PAYROLL_LOAN',
      installmentCents: 45_678,
      termMonths: 84,
      releasedCents: 1_234_567,
      bank: 'Banco Teste',
      closedAt: NOW.toISOString(),
      vinculoIds: ['vin_001'],
    });
  });

  it('null limpa o campo, campo ausente não muda, e customFields de outras chaves é preservado', async () => {
    const lead = (await state.prisma.lead!.create({
      data: { tenantId: 't1', contactId: 'c-x', source: 'WHATSAPP', customFields: { origem: 'site' }, dealBank: 'Banco Antigo', dealTermMonths: 60 },
    })) as Record<string, unknown>;
    const response = await request(await buildApp()).patch(`/api/leads/${lead.id}/deal`).send({ bank: null, product: '', netValue: 0 });
    expect(response.status).toBe(200);
    expect(lead).toMatchObject({ dealBank: null, dealProduct: null, dealReleasedCents: 0, dealTermMonths: 60 });
    expect(lead.customFields).toEqual({ origem: 'site', deal: { installmentValue: null, netValue: 0, term: 60, product: null, bank: null } });
  });

  it('valida o corpo (400) e respeita o tenant (404)', async () => {
    const lead = (await state.prisma.lead!.create({ data: { tenantId: 't1', contactId: 'c-x', source: 'WHATSAPP' } })) as { id: string };
    const server = await buildApp();
    for (const body of [{}, { installmentValue: '456,78' }, { netValue: -1 }, { term: 0 }, { term: 12.5 }, { term: 601 }, { desconhecido: 1 }, { bank: 'x'.repeat(121) }, { netValue: 1e12 }]) {
      const response = await request(server).patch(`/api/leads/${lead.id}/deal`).send(body);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await request(await buildApp({ tenantId: 't2' })).patch(`/api/leads/${lead.id}/deal`).send({ term: 12 })).status).toBe(404);
    expect((await request(server).patch('/api/leads/nao-existe/deal').send({ term: 12 })).status).toBe(404);
    expect(db.leads[0]).toMatchObject({ dealTermMonths: null });
  });
});

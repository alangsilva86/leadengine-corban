import express, { type RequestHandler } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyMetaEnv,
  createFakeGraph,
  createFakeMetaDb,
  createFakeMetaPrisma,
  graphError,
  META_TEST_ENV,
  ourSubscription,
  pageFixture,
  TEST_META_CONFIG,
  type FakeMetaDb,
  type FakeMetaPrisma,
} from '../../../../services/integrations/meta/connection/__tests__/helpers';

const state = vi.hoisted(() => ({ prisma: null as unknown as FakeMetaPrisma }));

vi.mock('../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../lib/socket-registry', () => ({ emitToTenant: vi.fn(), emitToTicket: vi.fn(), emitToUser: vi.fn() }));

import { emitToTenant } from '../../../../lib/socket-registry';
import { errorHandler } from '../../../../middleware/error-handler';
import { getAssetLeadsToken, markAssetIssue } from '../../../../services/integrations/meta/connection';
import { resetOAuthStateNonces, signOAuthState, verifyOAuthState } from '../../../../services/integrations/meta/connection/oauth-state';
import { buildMetaSignedRequest } from '../../../../services/integrations/meta/connection/signed-request';
import { runMetaHealthTick } from '../../../../services/integrations/meta/connection/health-worker';
import { MetaGraphError } from '../../../../services/integrations/meta/errors';
import { openAssetToken, sealAssetToken, sealAuthorizationToken } from '../../../../services/integrations/meta/token-vault';
import { metaConnectionRouter } from '../connection.router';
import { metaOauthPublicRouter } from '../oauth-public.router';

type Role = 'ADMIN' | 'SUPERVISOR' | 'AGENT';

const openServers: http.Server[] = [];

/** Mesmo cuidado de margens.routes.spec.ts: a porta fica só deste arquivo (wildcard + loopback). */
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

const buildApp = async ({ role = 'ADMIN', tenantId = 't1', userId }: { role?: Role; tenantId?: string; userId?: string } = {}) => {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  const withUser: RequestHandler = (req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = {
      id: userId ?? `user-${tenantId}`,
      tenantId,
      email: 'u@exemplo.com',
      name: 'Ana',
      role,
      isActive: true,
      permissions: [],
    };
    next();
  };
  app.use('/api/integrations/meta', metaOauthPublicRouter);
  app.use('/api/integrations/meta', withUser, metaConnectionRouter);
  app.use(errorHandler as unknown as express.ErrorRequestHandler);
  return listenIsolated(app);
};

let db: FakeMetaDb;
let restoreEnv: () => void;

const installGraph = (routes: Parameters<typeof createFakeGraph>[0]) => {
  const graph = createFakeGraph(routes);
  vi.stubGlobal('fetch', graph.fetchImpl);
  return graph;
};

const seedAsset = (overrides: Partial<FakeMetaDb['metaAssets'][number]> & { kind: 'FACEBOOK_PAGE' | 'INSTAGRAM_ACCOUNT'; externalId: string }) => {
  const now = new Date('2026-11-01T00:00:00Z');
  const row = {
    id: `seed-${overrides.kind}-${overrides.externalId}`,
    tenantId: 't1',
    pageId: overrides.externalId,
    name: `Ativo ${overrides.externalId}`,
    username: null,
    pictureUrl: null,
    tokenCiphertext: sealAssetToken(`old-token-${overrides.externalId}`, overrides.kind, overrides.externalId),
    grantedScopes: ['pages_messaging'],
    messagingEnabled: true,
    leadsEnabled: false,
    queueId: null,
    status: 'ACTIVE' as const,
    statusCode: null,
    statusDetail: null,
    statusChangedAt: null,
    lastCheckedAt: now,
    lastEventAt: null,
    connectedById: 'user-t1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  db.metaAssets.push(row);
  return row;
};

const seedAuthorization = ({
  tenantId = 't1',
  userId = 'user-t1',
  purpose = 'messaging',
  token = 'user-token',
  grantedScopes = ['pages_show_list', 'pages_messaging'],
  expiresAt = new Date(Date.now() + 10 * 60 * 1000),
}: Partial<{ tenantId: string; userId: string; purpose: string; token: string; grantedScopes: string[]; expiresAt: Date }> = {}) => {
  const id = `auth-${db.metaAuthorizations.length + 1}`;
  const row = {
    id,
    tenantId,
    userId,
    purpose,
    tokenCiphertext: sealAuthorizationToken(token, id),
    grantedScopes,
    clientBusinessId: null,
    expiresAt,
    consumedAt: null,
    createdAt: new Date(),
  };
  db.metaAuthorizations.push(row);
  return row;
};

beforeEach(() => {
  restoreEnv = applyMetaEnv();
  db = createFakeMetaDb();
  db.users.push({ id: 'user-t1', tenantId: 't1', name: 'Ana' }, { id: 'user-t2', tenantId: 't2', name: 'Bia' });
  db.queues.push({ id: 'q1', tenantId: 't1' }, { id: 'q-t2', tenantId: 't2' });
  state.prisma = createFakeMetaPrisma(db);
  resetOAuthStateNonces();
  vi.mocked(emitToTenant).mockClear();
});

afterEach(async () => {
  restoreEnv();
  vi.unstubAllGlobals();
  await Promise.all(openServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('sem configuração da Meta', () => {
  it('GET /status responde configured:false e o resto 503', async () => {
    delete process.env.META_APP_ID;
    const server = await buildApp();
    const status = await request(server).get('/api/integrations/meta/status');
    expect(status.status).toBe(200);
    expect(status.body.data).toMatchObject({ configured: false, leadsLoginAvailable: false, assets: [], attention: 0 });

    const start = await request(server).post('/api/integrations/meta/oauth/start').send({ purpose: 'messaging' });
    expect(start.status).toBe(503);
    expect(start.body.error.code).toBe('META_NOT_CONFIGURED');
  });
});

describe('papéis', () => {
  it('SUPERVISOR lê mas não escreve; AGENT não lê', async () => {
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    const supervisor = await buildApp({ role: 'SUPERVISOR' });
    expect((await request(supervisor).get('/api/integrations/meta/status')).status).toBe(200);
    expect((await request(supervisor).post('/api/integrations/meta/oauth/start').send({ purpose: 'messaging' })).status).toBe(403);
    expect((await request(supervisor).delete('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100')).status).toBe(403);

    const agent = await buildApp({ role: 'AGENT' });
    expect((await request(agent).get('/api/integrations/meta/status')).status).toBe(403);
  });

  it('status mostra só os ativos do tenant, com connectedBy e contagem de atenção', async () => {
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    seedAsset({ kind: 'INSTAGRAM_ACCOUNT', externalId: '900', pageId: '100', status: 'NEEDS_ATTENTION', statusCode: 'IG_MESSAGES_ACCESS_OFF' });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '200', tenantId: 't2', connectedById: 'user-t2' });
    const server = await buildApp();
    const response = await request(server).get('/api/integrations/meta/status');
    expect(response.body.data.configured).toBe(true);
    expect(response.body.data.assets).toHaveLength(2);
    expect(response.body.data.attention).toBe(1);
    const ig = response.body.data.assets.find((asset: { kind: string }) => asset.kind === 'INSTAGRAM_ACCOUNT');
    expect(ig.issue).toMatchObject({ code: 'IG_MESSAGES_ACCESS_OFF', title: 'Instagram sem acesso às mensagens' });
    expect(ig.connectedBy).toEqual({ id: 'user-t1', name: 'Ana' });
    expect(JSON.stringify(response.body)).not.toContain('tokenCiphertext');
  });
});

describe('login (oauth/start + callback)', () => {
  it('start devolve a URL do diálogo com config_id e um state assinado para o usuário', async () => {
    const server = await buildApp();
    const response = await request(server).post('/api/integrations/meta/oauth/start').send({ purpose: 'leads' });
    expect(response.status).toBe(200);
    const url = new URL(response.body.data.url);
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v27.0/dialog/oauth');
    expect(url.searchParams.get('config_id')).toBe('cfg-leads');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(TEST_META_CONFIG.oauthRedirectUri);
    expect(url.searchParams.get('state')).toBe(response.body.data.state);
    const payload = verifyOAuthState(response.body.data.state, { appSecret: META_TEST_ENV.META_APP_SECRET });
    expect(payload).toMatchObject({ tenantId: 't1', userId: 'user-t1', purpose: 'leads' });
  });

  it('start recusa reconnectAssetId de outro tenant', async () => {
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '200', tenantId: 't2' });
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/oauth/start')
      .send({ purpose: 'messaging', reconnectAssetId: 'seed-FACEBOOK_PAGE-200' });
    expect(response.status).toBe(404);
  });

  it('callback troca o code, grava a autorização selada e avisa o web por postMessage', async () => {
    const graph = installGraph({
      'GET oauth/access_token': (call) =>
        call.query.grant_type === 'fb_exchange_token' ? graphError(100, 'system user token') : { access_token: 'user-token-abc' },
      'GET me/permissions': { data: [{ permission: 'pages_messaging', status: 'granted' }, { permission: 'ads_read', status: 'declined' }] },
      'GET me': { id: 'sys', client_business_id: 'biz-1' },
    });
    const { state: signed } = signOAuthState({ tenantId: 't1', userId: 'user-t1', purpose: 'messaging' }, { appSecret: META_TEST_ENV.META_APP_SECRET });
    const server = await buildApp();
    const response = await request(server).get('/api/integrations/meta/oauth/callback').query({ code: 'the-code', state: signed });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
    expect(db.metaAuthorizations).toHaveLength(1);
    const authorization = db.metaAuthorizations[0]!;
    expect(authorization).toMatchObject({ tenantId: 't1', userId: 'user-t1', purpose: 'messaging', grantedScopes: ['pages_messaging'], clientBusinessId: 'biz-1' });
    expect(authorization.tokenCiphertext).not.toContain('user-token-abc');
    expect(response.text).toContain(`"authorizationId":"${authorization.id}"`);
    expect(response.text).toContain('"type":"meta:authorized"');
    expect(response.text).toContain('"origin":"https://app.exemplo.com.br"');
    expect(response.text).not.toContain('user-token-abc');
    // A troca do code levou client_secret; o code não volta na página.
    expect(graph.calls[0]).toMatchObject({ path: 'oauth/access_token', query: { code: 'the-code', client_id: META_TEST_ENV.META_APP_ID } });
    expect(response.text).not.toContain('the-code');

    // O mesmo state não cria outra autorização.
    const replay = await request(server).get('/api/integrations/meta/oauth/callback').query({ code: 'the-code', state: signed });
    expect(replay.status).toBe(409);
    expect(replay.text).toContain('STATE_REUSED');
    expect(db.metaAuthorizations).toHaveLength(1);
  });

  it('cancelamento na Meta vira meta:error ACCESS_DENIED com fallback de redirecionamento', async () => {
    const { state: signed } = signOAuthState({ tenantId: 't1', userId: 'user-t1', purpose: 'messaging' }, { appSecret: META_TEST_ENV.META_APP_SECRET });
    const server = await buildApp();
    const response = await request(server)
      .get('/api/integrations/meta/oauth/callback')
      .query({ error: 'access_denied', error_reason: 'user_denied', state: signed });
    expect(response.status).toBe(200);
    expect(response.text).toContain('"type":"meta:error"');
    expect(response.text).toContain('"code":"ACCESS_DENIED"');
    expect(response.text).toContain('https://app.exemplo.com.br/channels/meta?metaError=ACCESS_DENIED');
    expect(db.metaAuthorizations).toHaveLength(0);
  });

  it('state adulterado não troca code nenhum', async () => {
    const graph = installGraph({});
    const { state: signed } = signOAuthState({ tenantId: 't1', userId: 'user-t1', purpose: 'messaging' }, { appSecret: 'outro-segredo' });
    const server = await buildApp();
    const response = await request(server).get('/api/integrations/meta/oauth/callback').query({ code: 'x', state: signed });
    expect(response.status).toBe(400);
    expect(response.text).toContain('STATE_INVALID');
    expect(graph.calls).toHaveLength(0);
  });

  it('falha na troca do code vira TOKEN_EXCHANGE_FAILED', async () => {
    installGraph({ 'GET oauth/access_token': graphError(100, 'code expirado') });
    const { state: signed } = signOAuthState({ tenantId: 't1', userId: 'user-t1', purpose: 'messaging' }, { appSecret: META_TEST_ENV.META_APP_SECRET });
    const server = await buildApp();
    const response = await request(server).get('/api/integrations/meta/oauth/callback').query({ code: 'x', state: signed });
    expect(response.status).toBe(502);
    expect(response.text).toContain('TOKEN_EXCHANGE_FAILED');
  });
});

describe('escolha das contas', () => {
  const discoveryGraph = () =>
    installGraph({
      'GET me/accounts': {
        data: [
          pageFixture('101', { tasks: ['MESSAGING'], ig: { id: '901', username: 'loja' } }),
          pageFixture('102', { tasks: ['MANAGE'] }),
          pageFixture('103', { tasks: ['MANAGE'], ig: { id: '903', username: 'outra' } }),
          pageFixture('104', { tasks: ['ANALYZE'] }),
          pageFixture('105', { tasks: ['MANAGE'], ig: { id: '905', username: 'tomada' } }),
        ],
      },
    });

  it('mostra a disponibilidade de cada Página e Instagram', async () => {
    discoveryGraph();
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '102' });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '103', tenantId: 't2' });
    seedAsset({ kind: 'INSTAGRAM_ACCOUNT', externalId: '905', pageId: '105', tenantId: 't2' });
    const authorization = seedAuthorization();
    const server = await buildApp();
    const response = await request(server).get(`/api/integrations/meta/authorizations/${authorization.id}/assets`);
    expect(response.status).toBe(200);
    const data = response.body.data;
    expect(data.missingScopes).toEqual(expect.arrayContaining(['instagram_manage_messages', 'pages_manage_metadata']));
    const byId = Object.fromEntries(data.pages.map((page: { pageId: string }) => [page.pageId, page]));
    expect(byId['101']).toMatchObject({ availability: 'AVAILABLE', canConnect: true, instagram: { igId: '901', availability: 'AVAILABLE' } });
    expect(byId['102']).toMatchObject({ availability: 'CONNECTED_HERE', canConnect: true, connectedAssetId: 'seed-FACEBOOK_PAGE-102' });
    expect(byId['103']).toMatchObject({ availability: 'CONNECTED_ELSEWHERE', canConnect: false, connectedAssetId: null });
    expect(byId['104']).toMatchObject({ availability: 'INSUFFICIENT_ROLE', canConnect: false });
    expect(byId['105']).toMatchObject({ availability: 'AVAILABLE', instagram: { availability: 'CONNECTED_ELSEWHERE', connectedAssetId: null } });
    expect(JSON.stringify(data)).not.toContain('page-token');
  });

  it('com tarefas de mensagens, leads é INSUFFICIENT_ROLE', async () => {
    discoveryGraph();
    const authorization = seedAuthorization({ purpose: 'leads' });
    const server = await buildApp();
    const response = await request(server).get(`/api/integrations/meta/authorizations/${authorization.id}/assets`);
    const page101 = response.body.data.pages.find((page: { pageId: string }) => page.pageId === '101');
    expect(page101.availability).toBe('INSUFFICIENT_ROLE');
  });

  it('token de usuário do sistema: sem /me/accounts, usa as Páginas do portfólio', async () => {
    installGraph({
      'GET me/accounts': { data: [] },
      'GET me/businesses': { data: [{ id: 'biz-1' }] },
      'GET biz-1/owned_pages': { data: [pageFixture('301', { tasks: null })] },
      'GET biz-1/client_pages': graphError(200, 'no permission'),
    });
    const authorization = seedAuthorization();
    const server = await buildApp();
    const response = await request(server).get(`/api/integrations/meta/authorizations/${authorization.id}/assets`);
    expect(response.status).toBe(200);
    expect(response.body.data.pages).toEqual([expect.objectContaining({ pageId: '301', availability: 'AVAILABLE', canConnect: true })]);
  });

  it('autorização de outro usuário, de outro tenant, vencida ou usada é recusada', async () => {
    installGraph({ 'GET me/accounts': { data: [] }, 'GET me/businesses': { data: [] } });
    const otherUser = seedAuthorization({ userId: 'user-outro' });
    const otherTenant = seedAuthorization({ tenantId: 't2', userId: 'user-t1' });
    const expired = seedAuthorization({ expiresAt: new Date(Date.now() - 1000) });
    const consumed = seedAuthorization();
    db.metaAuthorizations.find((row) => row.id === consumed.id)!.consumedAt = new Date();
    const server = await buildApp();
    const get = (id: string) => request(server).get(`/api/integrations/meta/authorizations/${id}/assets`);
    expect((await get(otherUser.id)).status).toBe(404);
    expect((await get(otherTenant.id)).status).toBe(404);
    expect((await get(expired.id)).body.error.code).toBe('META_AUTHORIZATION_EXPIRED');
    expect((await get(consumed.id)).body.error.code).toBe('META_AUTHORIZATION_CONSUMED');
  });
});

describe('conectar e reconectar', () => {
  it('conecta Messenger + Instagram, assina a Página e marca Instagram sem acesso às mensagens', async () => {
    const graph = installGraph({
      'GET me/accounts': { data: [pageFixture('101', { tasks: ['MESSAGING'], ig: { id: '901', username: 'loja' } })] },
      'POST 101/subscribed_apps': { success: true },
      'GET 901/conversations': graphError(200, 'Instagram account has not enabled access to messages'),
    });
    const authorization = seedAuthorization();
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '101', messenger: true, instagram: true, leads: false, queueId: 'q1' }] });
    expect(response.status).toBe(200);
    expect(response.body.data.results).toEqual([
      expect.objectContaining({ pageId: '101', ok: true, issue: expect.objectContaining({ code: 'IG_MESSAGES_ACCESS_OFF' }) }),
    ]);
    const subscribe = graph.calls.find((call) => call.method === 'POST' && call.path === '101/subscribed_apps')!;
    expect(subscribe.query.access_token).toBe('page-token-101');
    expect(subscribe.query.appsecret_proof).toMatch(/^[0-9a-f]{64}$/);
    expect(subscribe.query.subscribed_fields!.split(',')).toEqual(
      expect.arrayContaining(['messages', 'messaging_postbacks', 'message_echoes', 'standby', 'messaging_handovers'])
    );
    expect(subscribe.query.subscribed_fields).not.toContain('leadgen');

    const page = db.metaAssets.find((asset) => asset.kind === 'FACEBOOK_PAGE')!;
    const ig = db.metaAssets.find((asset) => asset.kind === 'INSTAGRAM_ACCOUNT')!;
    expect(page).toMatchObject({ tenantId: 't1', externalId: '101', messagingEnabled: true, leadsEnabled: false, queueId: 'q1', status: 'ACTIVE' });
    expect(ig).toMatchObject({ externalId: '901', pageId: '101', username: 'loja', status: 'NEEDS_ATTENTION', statusCode: 'IG_MESSAGES_ACCESS_OFF' });
    expect(openAssetToken(page)).toBe('page-token-101');
    expect(db.metaAuthorizations[0]!.consumedAt).toBeInstanceOf(Date);
    expect(vi.mocked(emitToTenant)).toHaveBeenCalledWith('t1', 'meta.asset.updated', expect.objectContaining({ externalId: '101' }));

    const again = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '101', messenger: true, instagram: false, leads: false }] });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('META_AUTHORIZATION_CONSUMED');
  });

  it('nunca toma Página de outro tenant', async () => {
    const graph = installGraph({ 'GET me/accounts': { data: [pageFixture('103', { tasks: ['MANAGE'] })] } });
    const other = seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '103', tenantId: 't2' });
    const authorization = seedAuthorization();
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '103', messenger: true, instagram: false, leads: false }] });
    expect(response.status).toBe(200);
    expect(response.body.data.results[0]).toMatchObject({ ok: false, issue: { code: 'CONNECTED_ELSEWHERE' } });
    expect(db.metaAssets.find((asset) => asset.externalId === '103')).toEqual(other);
    expect(graph.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('função insuficiente e Página fora do login são recusadas', async () => {
    installGraph({ 'GET me/accounts': { data: [pageFixture('104', { tasks: ['ANALYZE'] })] } });
    const authorization = seedAuthorization();
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({
        authorizationId: authorization.id,
        selections: [
          { pageId: '104', messenger: true, instagram: false, leads: false },
          { pageId: '999', messenger: true, instagram: false, leads: false },
        ],
      });
    expect(response.body.data.results).toEqual([
      expect.objectContaining({ pageId: '104', ok: false, issue: expect.objectContaining({ code: 'INSUFFICIENT_ROLE' }) }),
      expect.objectContaining({ pageId: '999', ok: false, issue: expect.objectContaining({ code: 'PAGE_NOT_FOUND' }) }),
    ]);
    expect(db.metaAssets).toHaveLength(0);
  });

  it('reconectar troca o token e preserva fila, Lead Ads e o que já estava ligado', async () => {
    const graph = installGraph({
      'GET me/accounts': { data: [pageFixture('102', { tasks: ['MANAGE'], name: 'Nome novo' })] },
      'POST 102/subscribed_apps': { success: true },
    });
    seedAsset({
      kind: 'FACEBOOK_PAGE',
      externalId: '102',
      queueId: 'q1',
      leadsEnabled: true,
      messagingEnabled: false,
      status: 'DISCONNECTED',
      statusCode: 'TOKEN_INVALID',
    });
    const authorization = seedAuthorization({ grantedScopes: ['pages_messaging', 'leads_retrieval'], userId: 'user-t1' });
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '102', messenger: true, instagram: false, leads: false, queueId: null }] });
    expect(response.status).toBe(200);
    expect(db.metaAssets).toHaveLength(1);
    const asset = db.metaAssets[0]!;
    expect(asset).toMatchObject({
      id: 'seed-FACEBOOK_PAGE-102',
      name: 'Nome novo',
      queueId: 'q1',
      leadsEnabled: true,
      messagingEnabled: true,
      status: 'ACTIVE',
      statusCode: null,
      grantedScopes: ['leads_retrieval', 'pages_messaging'],
    });
    expect(openAssetToken(asset)).toBe('page-token-102');
    const fields = graph.calls.find((call) => call.method === 'POST')!.query.subscribed_fields!.split(',');
    expect(fields).toEqual(expect.arrayContaining(['messages', 'leadgen']));
  });

  it('liberar leads numa Página já conectada guarda o token de leads à parte e não troca o de mensagens', async () => {
    installGraph({
      'GET me/accounts': { data: [pageFixture('102', { tasks: ['MANAGE'] })] },
      'POST 102/subscribed_apps': { success: true },
    });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '102', messagingEnabled: true, leadsEnabled: false });
    const authorization = seedAuthorization({ purpose: 'leads', grantedScopes: ['leads_retrieval', 'pages_manage_ads'] });
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '102', messenger: false, instagram: false, leads: true, queueId: null }] });
    expect(response.status).toBe(200);
    const asset = db.metaAssets[0]! as typeof db.metaAssets[number] & { leadsTokenCiphertext?: string | null };
    expect(openAssetToken(asset)).toBe('old-token-102');
    expect(getAssetLeadsToken(asset)).toBe('page-token-102');
    expect(asset).toMatchObject({ messagingEnabled: true, leadsEnabled: true });
    expect(asset.grantedScopes).toEqual(['leads_retrieval', 'pages_manage_ads', 'pages_messaging']);
  });

  it('Página nova conectada pelo login de leads usa o mesmo token para os dois', async () => {
    installGraph({
      'GET me/accounts': { data: [pageFixture('103', { tasks: ['MANAGE'] })] },
      'POST 103/subscribed_apps': { success: true },
    });
    const authorization = seedAuthorization({ purpose: 'leads', grantedScopes: ['leads_retrieval'] });
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '103', messenger: false, instagram: false, leads: true, queueId: null }] });
    expect(response.status).toBe(200);
    const asset = db.metaAssets.find((row) => row.externalId === '103')!;
    expect(openAssetToken(asset)).toBe('page-token-103');
    expect(getAssetLeadsToken(asset)).toBe('page-token-103');
  });

  it('fila de outro tenant é recusada', async () => {
    const authorization = seedAuthorization();
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: authorization.id, selections: [{ pageId: '101', messenger: true, instagram: false, leads: false, queueId: 'q-t2' }] });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('META_QUEUE_NOT_FOUND');
    expect(db.metaAuthorizations[0]!.consumedAt).toBeNull();
  });

  it('valida o corpo com zod', async () => {
    const server = await buildApp();
    const response = await request(server)
      .post('/api/integrations/meta/assets')
      .send({ authorizationId: 'a', selections: [{ pageId: 'abc', messenger: false, instagram: false, leads: false }] });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('editar, desconectar e escutar', () => {
  it('PATCH liga Lead Ads e ajusta a assinatura da Página', async () => {
    const graph = installGraph({ 'POST 100/subscribed_apps': { success: true } });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    const server = await buildApp();
    const response = await request(server).patch('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100').send({ leadsEnabled: true, queueId: 'q1' });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ leadsEnabled: true, queueId: 'q1' });
    expect(graph.calls[0]!.query.subscribed_fields).toContain('leadgen');
  });

  it('PATCH recusa Lead Ads no Instagram e ativo de outro tenant', async () => {
    seedAsset({ kind: 'INSTAGRAM_ACCOUNT', externalId: '900', pageId: '100' });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '200', tenantId: 't2' });
    const server = await buildApp();
    expect((await request(server).patch('/api/integrations/meta/assets/seed-INSTAGRAM_ACCOUNT-900').send({ leadsEnabled: true })).body.error.code).toBe(
      'META_LEADS_PAGE_ONLY'
    );
    expect((await request(server).patch('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-200').send({ queueId: null })).status).toBe(404);
  });

  it('DELETE remove o app da Página quando não sobra nada; com o Instagram ainda ligado só ajusta os campos', async () => {
    const graph = installGraph({ 'POST 100/subscribed_apps': { success: true }, 'DELETE 100/subscribed_apps': { success: true } });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    seedAsset({ kind: 'INSTAGRAM_ACCOUNT', externalId: '900', pageId: '100' });
    const server = await buildApp();
    expect((await request(server).delete('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100')).status).toBe(200);
    expect(graph.calls.map((call) => call.method)).toEqual(['POST']);
    expect((await request(server).delete('/api/integrations/meta/assets/seed-INSTAGRAM_ACCOUNT-900')).status).toBe(200);
    expect(graph.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
    expect(db.metaAssets).toHaveLength(0);
    expect(vi.mocked(emitToTenant)).toHaveBeenCalledWith('t1', 'meta.asset.removed', expect.objectContaining({ externalId: '900' }));
  });

  it('DELETE apaga mesmo quando a Meta falha (melhor esforço)', async () => {
    installGraph({ 'DELETE 100/subscribed_apps': graphError(190, 'expired') });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    const server = await buildApp();
    expect((await request(server).delete('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100')).status).toBe(200);
    expect(db.metaAssets).toHaveLength(0);
  });

  it('listen diz se chegou evento depois de `since`', async () => {
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100', lastEventAt: new Date('2026-11-30T12:00:05Z') });
    const server = await buildApp({ role: 'SUPERVISOR' });
    const before = await request(server).get('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/listen').query({ since: '2026-11-30T12:00:00Z' });
    expect(before.body.data).toEqual({ received: true, lastEventAt: '2026-11-30T12:00:05.000Z' });
    const after = await request(server).get('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/listen').query({ since: '2026-11-30T12:00:10Z' });
    expect(after.body.data.received).toBe(false);
    expect((await request(server).get('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/listen').query({ since: 'ontem' })).status).toBe(400);
  });
});

describe('saúde', () => {
  const healthyDebug = { data: { is_valid: true, user_id: 'meta-user-1', scopes: ['pages_messaging', 'pages_manage_metadata'] } };

  it('app sumiu da Página: assina de novo e fica ACTIVE', async () => {
    const graph = installGraph({
      'GET debug_token': healthyDebug,
      'GET 100/subscribed_apps': { data: [] },
      'POST 100/subscribed_apps': { success: true },
    });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100', status: 'DISCONNECTED', statusCode: 'WEBHOOK_UNSUBSCRIBED' });
    const server = await buildApp();
    const response = await request(server).post('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/check');
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ status: 'ACTIVE', issue: null, grantedScopes: ['pages_manage_metadata', 'pages_messaging'] });
    expect(graph.calls.find((call) => call.path === 'debug_token')!.query.access_token).toBe(`${META_TEST_ENV.META_APP_ID}|${META_TEST_ENV.META_APP_SECRET}`);
    expect(graph.calls.some((call) => call.method === 'POST')).toBe(true);
    expect(vi.mocked(emitToTenant)).toHaveBeenCalledWith('t1', 'meta.asset.updated', expect.objectContaining({ status: 'ACTIVE' }));
  });

  it('não consegue assinar de novo → WEBHOOK_UNSUBSCRIBED', async () => {
    installGraph({
      'GET debug_token': healthyDebug,
      'GET 100/subscribed_apps': { data: [{ id: 'outro-app', subscribed_fields: ['messages'] }] },
      'POST 100/subscribed_apps': graphError(200, 'Requires pages_manage_metadata permission'),
    });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    const server = await buildApp();
    const response = await request(server).post('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/check');
    expect(response.body.data).toMatchObject({ status: 'DISCONNECTED', issue: { code: 'WEBHOOK_UNSUBSCRIBED' } });
  });

  it('token inválido (senha trocada) → DISCONNECTED/PASSWORD_CHANGED', async () => {
    installGraph({ 'GET debug_token': { data: { is_valid: false, error: { code: 190, subcode: 460, message: 'password changed' } } } });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    const server = await buildApp();
    const response = await request(server).post('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/check');
    expect(response.body.data).toMatchObject({ status: 'DISCONNECTED', issue: { code: 'PASSWORD_CHANGED' } });
  });

  it('Instagram perde o acesso às mensagens → NEEDS_ATTENTION; volta a ACTIVE quando o acesso volta', async () => {
    let igAllowed = false;
    installGraph({
      'GET debug_token': healthyDebug,
      'GET 100/subscribed_apps': ourSubscription(['messages', 'messaging_postbacks', 'messaging_referrals', 'message_echoes', 'message_reads', 'message_deliveries', 'message_reactions', 'standby', 'messaging_handovers']),
      'GET 900/conversations': () => (igAllowed ? { data: [] } : graphError(10, 'Instagram messaging access not allowed')),
    });
    seedAsset({ kind: 'INSTAGRAM_ACCOUNT', externalId: '900', pageId: '100' });
    const server = await buildApp();
    const first = await request(server).post('/api/integrations/meta/assets/seed-INSTAGRAM_ACCOUNT-900/check');
    expect(first.body.data).toMatchObject({ status: 'NEEDS_ATTENTION', issue: { code: 'IG_MESSAGES_ACCESS_OFF' } });
    igAllowed = true;
    const second = await request(server).post('/api/integrations/meta/assets/seed-INSTAGRAM_ACCOUNT-900/check');
    expect(second.body.data).toMatchObject({ status: 'ACTIVE', issue: null });
  });

  it('mantém LEADS_ACCESS_BLOCKED (do Lead Ads) quando o resto está bem; erro transitório não muda nada', async () => {
    let rateLimited = false;
    installGraph({
      'GET debug_token': () => (rateLimited ? graphError(4, 'Application request limit reached') : healthyDebug),
      'GET 100/subscribed_apps': ourSubscription(['leadgen']),
    });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100', messagingEnabled: false, leadsEnabled: true, status: 'NEEDS_ATTENTION', statusCode: 'LEADS_ACCESS_BLOCKED' });
    const server = await buildApp();
    const checked = await request(server).post('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/check');
    expect(checked.body.data).toMatchObject({ status: 'NEEDS_ATTENTION', issue: { code: 'LEADS_ACCESS_BLOCKED' } });

    rateLimited = true;
    const transient = await request(server).post('/api/integrations/meta/assets/seed-FACEBOOK_PAGE-100/check');
    expect(transient.body.data).toMatchObject({ status: 'NEEDS_ATTENTION', issue: { code: 'LEADS_ACCESS_BLOCKED' } });
  });

  it('worker verifica só ativos sem verificação nas últimas 6h e não faz nada sem configuração', async () => {
    const now = new Date('2026-11-30T12:00:00Z');
    const graph = createFakeGraph({
      'GET debug_token': { data: { is_valid: false, error: { code: 190, message: 'expired' } } },
    });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100', lastCheckedAt: new Date('2026-11-30T05:00:00Z') });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '101', lastCheckedAt: new Date('2026-11-30T11:00:00Z') });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '102', lastCheckedAt: null });

    expect(await runMetaHealthTick({ now, fetchImpl: graph.fetchImpl })).toEqual({ checked: 2, failed: 0 });
    const status = Object.fromEntries(db.metaAssets.map((asset) => [asset.externalId, asset.statusCode]));
    expect(status).toEqual({ '100': 'TOKEN_INVALID', '101': null, '102': 'TOKEN_INVALID' });
    expect(db.metaAssets.find((asset) => asset.externalId === '100')!.lastCheckedAt).toEqual(now);

    delete process.env.META_APP_SECRET;
    expect(await runMetaHealthTick({ now: new Date('2026-12-01T12:00:00Z'), fetchImpl: graph.fetchImpl })).toEqual({ checked: 0, failed: 0 });
  });
});

describe('markAssetIssue (usado por mensagens e Lead Ads)', () => {
  it('grava DISCONNECTED/NEEDS_ATTENTION, ignora transitórios e não rebaixa', async () => {
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    expect(await markAssetIssue('seed-FACEBOOK_PAGE-100', new MetaGraphError(400, { code: 4, message: 'limit' }))).toBeNull();
    expect(db.metaAssets[0]!.status).toBe('ACTIVE');

    const view = await markAssetIssue('seed-FACEBOOK_PAGE-100', new MetaGraphError(401, { code: 190, error_subcode: 458, message: 'removed' }));
    expect(view).toMatchObject({ status: 'DISCONNECTED', issue: { code: 'APP_REMOVED' } });
    expect(vi.mocked(emitToTenant)).toHaveBeenCalledWith('t1', 'meta.asset.updated', expect.objectContaining({ status: 'DISCONNECTED' }));

    await markAssetIssue('seed-FACEBOOK_PAGE-100', 'LEADS_ACCESS_BLOCKED');
    expect(db.metaAssets[0]).toMatchObject({ status: 'DISCONNECTED', statusCode: 'APP_REMOVED' });
  });
});

describe('callbacks assinados da Meta', () => {
  it('deauthorize confere o signed_request e marca APP_REMOVED nos ativos do usuário', async () => {
    installGraph({
      'GET debug_token': (call) =>
        call.query.input_token === 'old-token-100'
          ? { data: { is_valid: true, user_id: 'meta-user-9' } }
          : { data: { is_valid: true, user_id: 'outra-pessoa' } },
    });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '100' });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '200', tenantId: 't2' });
    const server = await buildApp();

    const bad = await request(server).post('/api/integrations/meta/deauthorize').type('form').send({ signed_request: 'abc.def' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_SIGNED_REQUEST');

    const forged = buildMetaSignedRequest({ user_id: 'meta-user-9' }, 'outro-segredo');
    expect((await request(server).post('/api/integrations/meta/deauthorize').type('form').send({ signed_request: forged })).status).toBe(400);

    const signed = buildMetaSignedRequest({ user_id: 'meta-user-9' }, META_TEST_ENV.META_APP_SECRET);
    const ok = await request(server).post('/api/integrations/meta/deauthorize').type('form').send({ signed_request: signed });
    expect(ok.status).toBe(200);
    await vi.waitFor(() => expect(db.metaAssets.find((asset) => asset.externalId === '100')!.statusCode).toBe('APP_REMOVED'));
    expect(db.metaAssets.find((asset) => asset.externalId === '200')!.status).toBe('ACTIVE');
  });

  it('data-deletion apaga as identidades e devolve url + confirmation_code verificável', async () => {
    db.socialIdentities.push({ id: 's1', scopedId: 'meta-user-9', tenantId: 't1' }, { id: 's2', scopedId: 'outro', tenantId: 't1' });
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '501', metaUserId: 'meta-user-9' } as Parameters<typeof seedAsset>[0]);
    seedAsset({ kind: 'FACEBOOK_PAGE', externalId: '502', metaUserId: 'outra-pessoa' } as Parameters<typeof seedAsset>[0]);
    Object.assign(seedAuthorization(), { metaUserId: 'meta-user-9' });
    const server = await buildApp();
    const signed = buildMetaSignedRequest({ user_id: 'meta-user-9' }, META_TEST_ENV.META_APP_SECRET);
    const response = await request(server).post('/api/integrations/meta/data-deletion').type('form').send({ signed_request: signed });
    expect(response.status).toBe(200);
    expect(response.body.confirmation_code).toEqual(expect.any(String));
    const url = new URL(response.body.url);
    expect(url.origin).toBe('https://api.exemplo.com.br');
    expect(url.searchParams.get('code')).toBe(response.body.confirmation_code);
    expect(db.socialIdentities.map((row) => row.id)).toEqual(['s2']);
    // O que é da pessoa que fez login (ativos que ela conectou, com tokens, e logins pendentes) sai; o resto fica.
    expect(db.metaAssets.map((row) => row.externalId)).toEqual(['502']);
    expect(db.metaAuthorizations).toHaveLength(0);

    const status = await request(server).get('/api/integrations/meta/data-deletion/status').query({ code: response.body.confirmation_code });
    expect(status.body.data.status).toBe('COMPLETED');
    expect((await request(server).get('/api/integrations/meta/data-deletion/status').query({ code: 'falso.x.y' })).status).toBe(404);

    const unsigned = await request(server).post('/api/integrations/meta/data-deletion').type('form').send({ signed_request: 'x' });
    expect(unsigned.status).toBe(400);
  });
});

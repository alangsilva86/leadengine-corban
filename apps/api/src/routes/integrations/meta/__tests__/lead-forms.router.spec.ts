import express, { type RequestHandler } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb } from '../../../../services/integrations/meta/leads/__tests__/fake-prisma';
import { createFakeGraph, graphLead, MAPPING, NOW, QUESTIONS, seedForm, seedPage } from '../../../../services/integrations/meta/leads/__tests__/helpers';

const state = vi.hoisted(() => ({ prisma: null as unknown }));

vi.mock('../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../lib/socket-registry', () => ({ emitToTenant: vi.fn(), emitToTicket: vi.fn() }));
vi.mock('../../../../services/integrations/meta/connection', () => ({
  getAssetAccessToken: vi.fn(() => 'page-token'),
  getAssetLeadsToken: vi.fn(() => 'page-token'),
  setLeadsReconnectHandler: vi.fn(),
  markAssetIssue: vi.fn(async () => null),
  markAssetActive: vi.fn(async () => null),
}));

import { errorHandler } from '../../../../middleware/error-handler';
import { markAssetIssue } from '../../../../services/integrations/meta/connection';
import { MetaGraphError } from '../../../../services/integrations/meta/errors';
import { setLeadsGraphClientFactory } from '../../../../services/integrations/meta/leads/graph';
import { metaLeadFormsRouter } from '../lead-forms.router';

type Role = 'ADMIN' | 'SUPERVISOR' | 'AGENT';

const openServers: http.Server[] = [];

/** Mesmo cuidado de routes/__tests__/margens.routes.spec.ts: porta exclusiva nos dois endereços. */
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

const buildApp = ({ role = 'ADMIN' as Role, tenantId = 't1' } = {}) => {
  const app = express();
  app.use(express.json());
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
  app.use('/api/integrations/meta', withUser, metaLeadFormsRouter);
  app.use(errorHandler as unknown as express.ErrorRequestHandler);
  return listenIsolated(app);
};

let db: FakeDb;
let graph: ReturnType<typeof createFakeGraph>;

const flushBackground = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(() => {
  db = createFakeDb();
  state.prisma = createFakePrisma(db);
  graph = createFakeGraph();
  setLeadsGraphClientFactory(() => graph.client);
  seedPage(db);
  db.queues.push({ id: 'q1', tenantId: 't1', name: 'Vendas' }, { id: 'q-t2', tenantId: 't2', name: 'Outra' });
  db.users.push({ id: 'u1', tenantId: 't1', name: 'Bia', isActive: true }, { id: 'u-t2', tenantId: 't2', name: 'Zé', isActive: true });
  vi.clearAllMocks();
});

afterEach(() => {
  setLeadsGraphClientFactory(null);
});

afterAll(async () => {
  await Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('autorização e tenant', () => {
  it('SUPERVISOR lê; AGENT não', async () => {
    seedForm(db);
    const supervisor = await buildApp({ role: 'SUPERVISOR' });
    const read = await request(supervisor).get('/api/integrations/meta/assets/asset-1/forms');
    expect(read.status).toBe(200);
    expect(read.body.data).toEqual([
      expect.objectContaining({
        id: 'form-row-1',
        formId: 'form-1',
        enabled: true,
        questions: QUESTIONS,
        fieldMapping: MAPPING,
        ownerStrategy: 'UNASSIGNED',
        stats: { received: 0, lastLeadAt: null, failed: 0 },
        issue: null,
      }),
    ]);

    const agent = await buildApp({ role: 'AGENT' });
    expect((await request(agent).get('/api/integrations/meta/assets/asset-1/forms')).status).toBe(403);
  });

  it('escrita só ADMIN', async () => {
    seedForm(db);
    const supervisor = await buildApp({ role: 'SUPERVISOR' });
    const response = await request(supervisor).put('/api/integrations/meta/forms/form-1').send({ tags: ['x'] });
    expect(response.status).toBe(403);
    expect((await request(supervisor).post('/api/integrations/meta/forms/form-1/backfill')).status).toBe(403);
    expect((await request(supervisor).post('/api/integrations/meta/forms/form-1/test-lead')).status).toBe(403);
  });

  it('ativo e formulário de outro tenant respondem 404', async () => {
    seedForm(db);
    const other = await buildApp({ tenantId: 't2' });
    expect((await request(other).get('/api/integrations/meta/assets/asset-1/forms')).status).toBe(404);
    expect((await request(other).put('/api/integrations/meta/forms/form-1').send({ enabled: false })).status).toBe(404);
    expect((await request(other).get('/api/integrations/meta/forms/form-row-1/intakes')).status).toBe(404);
    expect(db.metaLeadForms[0]).toMatchObject({ enabled: true });
  });
});

describe('GET /assets/:assetId/forms', () => {
  it('sincroniza com a Meta no primeiro acesso e com refresh=1, preservando a configuração', async () => {
    const app = await buildApp();
    graph.setForms([{ id: 'form-1', name: 'Consignado', status: 'ACTIVE', locale: 'pt_BR', leads_count: 12, created_time: '2026-11-01T10:00:00+0000', questions: QUESTIONS }]);

    const first = await request(app).get('/api/integrations/meta/assets/asset-1/forms');
    expect(first.status).toBe(200);
    expect(first.body.data[0]).toMatchObject({ formId: 'form-1', enabled: false, leadsCount: 12, createdTime: '2026-11-01T10:00:00.000Z' });
    expect(first.body.data[0].fieldMapping.cpf).toEqual({ target: 'contact.document', origin: 'suggested' });

    db.metaLeadForms[0]!.enabled = true;
    db.metaLeadForms[0]!.fieldMapping = { ...MAPPING, cpf: { target: 'custom.cpfConjuge', origin: 'manual' } };
    db.metaLeadForms[0]!.tags = ['inss'];
    graph.setForms([{ id: 'form-1', name: 'Consignado v2', status: 'ACTIVE', leads_count: 13, questions: QUESTIONS }]);

    const refreshed = await request(app).get('/api/integrations/meta/assets/asset-1/forms?refresh=1');
    expect(refreshed.body.data[0]).toMatchObject({ name: 'Consignado v2', leadsCount: 13, enabled: true, tags: ['inss'] });
    expect(refreshed.body.data[0].fieldMapping.cpf).toEqual({ target: 'custom.cpfConjuge', origin: 'manual' });
    expect(graph.paginate).toHaveBeenCalledTimes(2);
  });

  it('erro de permissão da Meta → 502 com o problema em português e o ativo marcado', async () => {
    const app = await buildApp();
    graph.failOnce('page-1/leadgen_forms', new MetaGraphError(403, { code: 200, message: 'Permissions error', fbtrace_id: 'abc' }));
    const response = await request(app).get('/api/integrations/meta/assets/asset-1/forms');
    expect(response.status).toBe(502);
    expect(response.body.error).toMatchObject({
      code: 'META_GRAPH_ERROR',
      message: 'A Meta bloqueou o acesso do LeadEngine aos leads desta Página',
      details: { issue: { code: 'LEADS_ACCESS_BLOCKED' }, technical: { code: 200, fbtraceId: 'abc' } },
    });
    expect(markAssetIssue).toHaveBeenCalledWith('asset-1', 'LEADS_ACCESS_BLOCKED', expect.anything());
  });
});

describe('PUT /forms/:formId', () => {
  it('ligar exige telefone e nome mapeados', async () => {
    seedForm(db, { enabled: false });
    const app = await buildApp();
    const response = await request(app)
      .put('/api/integrations/meta/forms/form-1')
      .send({ enabled: true, fieldMapping: { email: { target: 'contact.email', origin: 'manual' } } });
    expect(response.status).toBe(400);
    expect(response.body.error.details.errors.map((error: { message: string }) => error.message)).toEqual([
      'Para ligar o formulário, escolha a pergunta do telefone.',
      'Para ligar o formulário, escolha a pergunta do nome.',
    ]);
    expect(db.metaLeadForms[0]).toMatchObject({ enabled: false });
  });

  it('um destino de contato por pergunta; perguntas e destinos válidos', async () => {
    seedForm(db, { enabled: false });
    const app = await buildApp();
    const duplicate = await request(app)
      .put('/api/integrations/meta/forms/form-1')
      .send({
        fieldMapping: {
          phone_number: { target: 'contact.phone', origin: 'auto' },
          cpf: { target: 'contact.phone', origin: 'manual' },
          inexistente: { target: 'ignore', origin: 'manual' },
        },
      });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error.details.errors).toEqual([
      { field: 'fieldMapping.cpf', message: 'O destino contact.phone já é usado pela pergunta "phone_number".' },
      { field: 'fieldMapping.inexistente', message: 'Esta pergunta não existe no formulário.' },
    ]);

    const badTarget = await request(app)
      .put('/api/integrations/meta/forms/form-1')
      .send({ fieldMapping: { cpf: { target: 'contact.senha' } } });
    expect(badTarget.status).toBe(400);
    expect(badTarget.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('fila e dono precisam ser do tenant; FIXED exige dono', async () => {
    seedForm(db);
    const app = await buildApp();
    const response = await request(app).put('/api/integrations/meta/forms/form-1').send({ queueId: 'q-t2', ownerStrategy: 'FIXED', ownerId: 'u-t2' });
    expect(response.status).toBe(400);
    expect(response.body.error.details.errors.map((error: { field: string }) => error.field)).toEqual(['queueId', 'ownerId']);

    const noOwner = await request(app).put('/api/integrations/meta/forms/form-1').send({ ownerStrategy: 'FIXED' });
    expect(noOwner.status).toBe(400);
    expect(noOwner.body.error.details.errors).toEqual([{ field: 'ownerId', message: 'Escolha o dono dos leads deste formulário.' }]);
  });

  it('salva e, ao ligar, processa os leads que esperavam', async () => {
    seedForm(db, { enabled: false });
    graph.addLead(graphLead('lg-1', { full_name: 'Maria', phone_number: '+5511988887777' }));
    db.metaLeadIntakes.push({
      id: 'i1',
      tenantId: 't1',
      leadgenId: 'lg-1',
      formId: 'form-1',
      pageId: 'page-1',
      source: 'webhook',
      submittedAt: NOW,
      status: 'PENDING',
      errorCode: 'FORM_DISABLED',
      attempts: 1,
      answers: null,
      isTest: false,
      createdAt: NOW,
    });
    const app = await buildApp();
    const response = await request(app)
      .put('/api/integrations/meta/forms/form-row-1')
      .send({ enabled: true, fieldMapping: MAPPING, queueId: 'q1', ownerStrategy: 'FIXED', ownerId: 'u1', tags: ['inss', 'inss', 'novembro'], recordConsent: false });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ enabled: true, queueId: 'q1', ownerStrategy: 'FIXED', ownerId: 'u1', tags: ['inss', 'novembro'], recordConsent: false });

    await flushBackground();
    expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PROCESSED' });
    expect(db.leads[0]).toMatchObject({ userId: 'u1', tags: ['inss', 'novembro', 'lead-ads'] });
    expect(db.consents).toHaveLength(0);
  });
});

describe('mapeamento, importação, teste e recebimentos', () => {
  it('mapping-suggestion devolve o auto-mapeamento e a amostra mascarada', async () => {
    seedForm(db, { fieldMapping: {} });
    db.metaLeadIntakes.push({
      id: 'i1',
      tenantId: 't1',
      leadgenId: 'lg-1',
      formId: 'form-1',
      pageId: 'page-1',
      source: 'webhook',
      submittedAt: NOW,
      status: 'PROCESSED',
      isTest: false,
      answers: {
        field_data: [
          { name: 'full_name', values: ['Maria da Silva'] },
          { name: 'phone_number', values: ['+5511988887777'] },
          { name: 'email', values: ['maria@exemplo.com'] },
          { name: 'cpf', values: ['529.982.247-25'] },
          { name: 'nb', values: ['1234567890'] },
        ],
      },
      createdAt: NOW,
    });
    const app = await buildApp({ role: 'SUPERVISOR' });
    const response = await request(app).get('/api/integrations/meta/forms/form-1/mapping-suggestion');
    expect(response.status).toBe(200);
    expect(response.body.data.fieldMapping).toMatchObject({
      full_name: { target: 'contact.fullName', origin: 'auto' },
      cpf: { target: 'contact.document', origin: 'suggested' },
      nb: { target: 'custom.benefitNumber', origin: 'suggested' },
      data_nasc: { target: 'contact.birthDate', origin: 'suggested' },
    });
    expect(response.body.data.sample).toEqual({
      full_name: 'Maria d. S.',
      phone_number: '•••• 7777',
      email: 'm•••@exemplo.com',
      cpf: '•••.•••.•••-25',
      nb: '••••••••90',
    });
  });

  it('importação: prévia, início em segundo plano e 409 se já está rodando', async () => {
    seedForm(db);
    graph.setFormLeads('form-1', [graphLead('lg-1', { full_name: 'A', phone_number: '+5511900001111' }), graphLead('lg-2', { full_name: 'B', phone_number: '+5511900002222' })]);
    const app = await buildApp();
    const preview = await request(app).get('/api/integrations/meta/forms/form-1/backfill-preview');
    expect(preview.body.data).toEqual({ available: 2, since: expect.any(String) });

    // A leitura completa da importação (3ª chamada) espera até liberarmos: a importação fica "em andamento".
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = graph.paginate.getMockImplementation()!;
    graph.paginate
      .mockImplementationOnce(original)
      .mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        await gate;
        return original(...args);
      });

    const started = await request(app).post('/api/integrations/meta/forms/form-1/backfill');
    expect(started.status).toBe(202);
    expect(started.body.data).toEqual({ jobStarted: true, available: 2 });
    const again = await request(app).post('/api/integrations/meta/forms/form-1/backfill');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('BACKFILL_RUNNING');

    release();
    await flushBackground();
    expect(db.contacts).toHaveLength(2);
    expect(db.metaLeadForms[0]!.backfilledAt).toBeInstanceOf(Date);
  });

  it('lead de teste e progresso; recebimentos com o problema em português', async () => {
    seedForm(db);
    const app = await buildApp();
    const created = await request(app).post('/api/integrations/meta/forms/form-1/test-lead');
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({ intakeId: expect.any(String), leadgenId: 'test-lead-1' });

    const progress = await request(app).get('/api/integrations/meta/forms/form-1/test-lead/test-lead-1');
    expect(progress.status).toBe(200);
    expect(progress.body.data.steps).toHaveLength(4);
    expect((await request(app).get('/api/integrations/meta/forms/form-1/test-lead/outro')).status).toBe(404);

    db.metaLeadIntakes.push({
      id: 'i-blocked',
      tenantId: 't1',
      leadgenId: 'lg-blocked',
      formId: 'form-1',
      pageId: 'page-1',
      source: 'webhook',
      submittedAt: new Date(Date.now() + 60_000),
      status: 'FAILED',
      errorCode: 'LEADS_ACCESS_BLOCKED',
      isTest: false,
      matchedExisting: false,
      contactId: null,
      leadId: null,
      createdAt: NOW,
    });
    const intakes = await request(app).get('/api/integrations/meta/forms/form-1/intakes?limit=1');
    expect(intakes.status).toBe(200);
    expect(intakes.body.data).toEqual([
      expect.objectContaining({ id: 'i-blocked', status: 'FAILED', isTest: false, issue: expect.objectContaining({ code: 'LEADS_ACCESS_BLOCKED' }) }),
    ]);
    expect((await request(app).get('/api/integrations/meta/forms/form-1/intakes?limit=500')).status).toBe(400);
  });
});

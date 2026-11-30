import express, { type RequestHandler } from 'express';
import http from 'node:http';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, ENABLED_OUTREACH, type FakeDb } from '../../services/outreach/__tests__/fake-prisma';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as Record<string, unknown> }));
const storage = vi.hoisted(() => ({ updateContact: vi.fn() }));

vi.mock('../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@ticketz/storage', () => ({
  updateContact: storage.updateContact,
  applyBulkContactsAction: vi.fn(),
  createContact: vi.fn(),
  getContactById: vi.fn(),
  listContactInteractions: vi.fn(),
  listContactTags: vi.fn(),
  listContacts: vi.fn(),
  logContactInteraction: vi.fn(),
  mergeContacts: vi.fn(),
}));

import { outreachRouter } from '../outreach';
import { contactConsentsRouter } from '../contact-consents';
import { contactsRouter } from '../contacts';
import { errorHandler } from '../../middleware/error-handler';
import { fingerprintPhone } from '../../services/outreach/phone-hash';

const NOW = new Date('2026-11-24T14:00:00.000Z');
const CONTACT_ID = 'ckcontact000000000000001';

const buildApp = (role: 'ADMIN' | 'SUPERVISOR' | 'AGENT' = 'ADMIN') => {
  const app = express();
  app.use(express.json());
  const withUser: RequestHandler = (req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = {
      id: 'user-1',
      tenantId: 't1',
      email: 'u@x.com',
      name: 'Ana',
      role,
      isActive: true,
      permissions: [],
    };
    next();
  };
  app.use('/api/contacts', withUser, contactConsentsRouter);
  app.use('/api/contacts', withUser, contactsRouter);
  app.use('/api/outreach', withUser, outreachRouter);
  app.use(errorHandler as unknown as express.ErrorRequestHandler);
  // Servidor explícito em 127.0.0.1: com listen(0) implícito o supertest pode escutar em "::" e conectar em
  // 127.0.0.1, caindo no servidor de outro worker quando a suíte roda em paralelo (404 intermitente).
  const server = http.createServer(app).listen(0, '127.0.0.1');
  openServers.push(server);
  return server;
};

const openServers: http.Server[] = [];

const seed = (outreach: Record<string, unknown> = {}) => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', settings: { timezone: 'America/Sao_Paulo', outreach } });
  db.contacts.push({
    id: CONTACT_ID,
    tenantId: 't1',
    fullName: 'Maria Souza',
    firstName: 'Maria',
    displayName: 'Maria Souza',
    primaryPhone: '+5511988887777',
    isInssBeneficiary: false,
    inssBenefitGrantedAt: null,
  });
  db.instances.push({ id: 'i1', tenantId: 't1', brokerId: 'b1', metadata: { outreach: { firstConnectedAt: '2026-10-01T00:00:00.000Z' } } });
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  storage.updateContact.mockReset();
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(openServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('GET/PUT /api/outreach/settings', () => {
  it('devolve o padrão desligado e só ADMIN salva', async () => {
    seed();
    const get = await request(buildApp('AGENT')).get('/api/outreach/settings');
    expect(get.status).toBe(200);
    expect(get.body.data).toMatchObject({ enabled: false, timezone: 'America/Sao_Paulo', limits: { dailyCap: 80, tenantDailyCap: 80, pacingSeconds: 90 } });
    const put = await request(buildApp('AGENT')).put('/api/outreach/settings').send({ enabled: false });
    expect(put.status).toBe(403);
  });

  it('teto diário do tenant: padrão 80, ajustável só por ADMIN (e só para baixo)', async () => {
    const db = seed();
    for (const role of ['AGENT', 'SUPERVISOR'] as const) {
      const denied = await request(buildApp(role)).put('/api/outreach/settings').send({ limits: { tenantDailyCap: 10 } });
      expect(denied.status).toBe(403);
    }
    expect((db.tenants[0]!.settings as Record<string, unknown>).outreach).toEqual({});

    const lowered = await request(buildApp()).put('/api/outreach/settings').send({ limits: { tenantDailyCap: 40 } });
    expect(lowered.status).toBe(200);
    expect(lowered.body.data.limits.tenantDailyCap).toBe(40);
    expect(lowered.body.meta.defaults.limits.tenantDailyCap).toBe(80);
    expect((db.tenants[0]!.settings as { outreach: { limits: unknown } }).outreach.limits).toEqual({ tenantDailyCap: 40 });

    const raised = await request(buildApp()).put('/api/outreach/settings').send({ limits: { tenantDailyCap: 500 } });
    expect(raised.body.data.limits.tenantDailyCap).toBe(80);
  });

  it('exige identidade para ativar (400 OUTREACH_IDENTITY_REQUIRED no formato padrão)', async () => {
    const db = seed();
    const response = await request(buildApp()).put('/api/outreach/settings').send({ enabled: true, identity: { companyName: 'ACME' } });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      error: expect.objectContaining({ code: 'OUTREACH_IDENTITY_REQUIRED', message: expect.any(String), details: { missing: ['cnpj', 'partnerBank'] } }),
    });
    expect((db.tenants[0]!.settings as Record<string, unknown>).outreach).toEqual({});
  });

  it('salva com jsonb_set, recorta limites para o lado restritivo e valida o corpo', async () => {
    const db = seed();
    const response = await request(buildApp())
      .put('/api/outreach/settings')
      .send({ ...ENABLED_OUTREACH, limits: { dailyCap: 30, pacingSeconds: 5 }, contactHours: { saturday: null } });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ enabled: true, limits: { dailyCap: 30, pacingSeconds: 90 }, contactHours: { saturday: null } });
    const stored = (db.tenants[0]!.settings as Record<string, unknown>);
    expect(stored.timezone).toBe('America/Sao_Paulo');
    expect(stored.outreach).toMatchObject({ enabled: true, limits: { dailyCap: 30 } });
    const invalid = await request(buildApp()).put('/api/outreach/settings').send({ timezone: 'Mars/Base', unknown: 1 });
    expect({ status: invalid.status, body: invalid.body }).toMatchObject({ status: 400 });
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('GET /api/outreach/instances/:id/health', () => {
  it('devolve orçamento, pausa e cota; 404 para instância de outro tenant', async () => {
    const db = seed(ENABLED_OUTREACH);
    (db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach = {
      firstConnectedAt: '2026-10-01T00:00:00.000Z',
      capStatus: 'FIRST_WARNING',
      quotaTotal: 1000,
      quotaUsed: 100,
      cycleEndsAt: '2026-11-30T00:00:00.000Z',
      pausedUntil: '2026-11-25T14:00:00.000Z',
      pauseReason: 'REACHOUT_RESTRICTED_463',
    };
    db.events.push({ id: 'e1', tenantId: 't1', instanceId: 'i1', type: 'FIRST_CONTACT_SENT', contactId: 'x', createdAt: new Date(NOW.getTime() - 60_000) });
    const response = await request(buildApp('AGENT')).get('/api/outreach/instances/i1/health');
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      instanceId: 'i1',
      firstContactsToday: 1,
      dailyLimit: 40,
      paused: { until: '2026-11-25T14:00:00.000Z', reason: 'REACHOUT_RESTRICTED_463' },
      hardStop: null,
      capStatus: 'FIRST_WARNING',
      quota: { total: 1000, used: 100, cycleEndsAt: '2026-11-30T00:00:00.000Z' },
      replyRate7d: null,
      possibleBlockRate: null,
      firstConnectedAt: '2026-10-01T00:00:00.000Z',
      newNumberHours: 72,
      newNumberUntil: '2026-10-04T00:00:00.000Z',
      nextAllowedAt: '2026-11-25T14:00:00.000Z',
    });
    expect((await request(buildApp()).get('/api/outreach/instances/other/health')).status).toBe(404);
  });

  it('expõe o limite efetivo de "número novo" do tenant e quando ele acaba (null sem primeira conexão)', async () => {
    const db = seed({ ...ENABLED_OUTREACH, limits: { newNumberHours: 120 } });
    (db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach = { firstConnectedAt: '2026-11-23T10:00:00.000Z' };
    const response = await request(buildApp('AGENT')).get('/api/outreach/instances/i1/health');
    expect(response.body.data).toMatchObject({
      firstConnectedAt: '2026-11-23T10:00:00.000Z',
      newNumberHours: 120,
      newNumberUntil: '2026-11-28T10:00:00.000Z',
    });
    (db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach = {};
    const unknown = await request(buildApp('AGENT')).get('/api/outreach/instances/i1/health');
    expect(unknown.body.data).toMatchObject({ firstConnectedAt: null, newNumberHours: 120, newNumberUntil: null });
  });
});

describe('/api/outreach/suppressions', () => {
  it('consulta, inclui (idempotente) e protege a listagem completa', async () => {
    const db = seed();
    const add = await request(buildApp('AGENT')).post('/api/outreach/suppressions').send({ phone: '(11) 98888-7777', reason: 'MANUAL', source: 'reclamação por telefone' });
    expect(add.status).toBe(201);
    expect(add.body.data).toMatchObject({ reason: 'MANUAL', phoneLast4: '7777', created: true });
    expect(db.suppressions[0]!.phoneHash).toBe(fingerprintPhone('+5511988887777')!.hash);
    expect((await request(buildApp()).post('/api/outreach/suppressions').send({ phone: '11988887777', reason: 'MANUAL' })).status).toBe(200);
    const check = await request(buildApp('AGENT')).get('/api/outreach/suppressions').query({ phone: '+55 11 98888-7777' });
    expect(check.body.data).toMatchObject({ suppressed: true, entries: [expect.objectContaining({ reason: 'MANUAL' })] });
    expect(JSON.stringify(check.body)).not.toContain('988887777');
    expect((await request(buildApp('AGENT')).get('/api/outreach/suppressions')).status).toBe(403);
    expect((await request(buildApp('SUPERVISOR')).get('/api/outreach/suppressions')).body.data.total).toBe(1);
    expect((await request(buildApp()).post('/api/outreach/suppressions').send({ phone: '12', reason: 'MANUAL' })).status).toBe(400);
    expect((await request(buildApp()).post('/api/outreach/suppressions').send({ phone: '11988887777', reason: 'NOPE' })).status).toBe(400);
  });

  it('OPT_OUT informado pelo operador revoga os consentimentos do número (consentsRevoked)', async () => {
    const db = seed();
    db.consents.push({ id: 'k1', tenantId: 't1', contactId: CONTACT_ID, legalBasis: 'CONSENT', revokedAt: null, createdAt: NOW });
    const optOut = await request(buildApp('AGENT')).post('/api/outreach/suppressions').send({ phone: '11 98888-7777', reason: 'OPT_OUT' });
    expect(optOut.status).toBe(201);
    expect(optOut.body.data).toMatchObject({ reason: 'OPT_OUT', created: true, consentsRevoked: 1 });
    expect(db.consents[0]!.revokedAt).toBeInstanceOf(Date);
    const manual = await request(buildApp()).post('/api/outreach/suppressions').send({ phone: '11 98888-7777', reason: 'MANUAL' });
    expect(manual.body.data).toMatchObject({ reason: 'MANUAL', consentsRevoked: 0 });
  });

  it('importa CSV (text/csv) e JSON; só ADMIN; motivo e origem obrigatórios', async () => {
    const db = seed();
    const csv = await request(buildApp())
      .post('/api/outreach/suppressions/import')
      .query({ reason: 'NAO_ME_PERTURBE', source: 'naomeperturbe 2026-11' })
      .set('Content-Type', 'text/csv')
      .send('telefone\n11988887777\n(11) 97777-6666\n11988887777\nabc123\n');
    expect(csv.status).toBe(200);
    expect(csv.body.data).toEqual({ imported: 2, duplicates: 1, invalid: 1 });
    const json = await request(buildApp())
      .post('/api/outreach/suppressions/import')
      .send({ phones: ['11977776666', '+55 21 99999-0000'], reason: 'STATE_LIST', source: 'Procon-SP' });
    expect(json.body.data).toEqual({ imported: 2, duplicates: 0, invalid: 0 });
    expect(db.suppressions).toHaveLength(4);
    expect((await request(buildApp('SUPERVISOR')).post('/api/outreach/suppressions/import').send({ phones: [], reason: 'MANUAL', source: 'x' })).status).toBe(403);
    expect((await request(buildApp()).post('/api/outreach/suppressions/import').send({ phones: ['1'], reason: 'OPT_OUT', source: 'x' })).status).toBe(400);
    expect((await request(buildApp()).post('/api/outreach/suppressions/import').send({ phones: ['1'], reason: 'MANUAL' })).status).toBe(400);
  });

  it('exclui só MANUAL/INVALID_NUMBER e audita', async () => {
    const db = seed();
    db.suppressions.push({ id: 'manual-1', tenantId: 't1', phoneHash: 'a'.repeat(64), phoneLast4: '1111', reason: 'MANUAL', createdAt: NOW });
    db.suppressions.push({ id: 'optout-1', tenantId: 't1', phoneHash: 'b'.repeat(64), phoneLast4: '2222', reason: 'OPT_OUT', createdAt: NOW });
    expect((await request(buildApp('AGENT')).delete('/api/outreach/suppressions/manual-1')).status).toBe(403);
    const blocked = await request(buildApp()).delete('/api/outreach/suppressions/optout-1');
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('SUPPRESSION_NOT_REMOVABLE');
    expect((await request(buildApp('SUPERVISOR')).delete('/api/outreach/suppressions/manual-1')).status).toBe(200);
    expect(db.suppressions.map((entry) => entry.id)).toEqual(['optout-1']);
    expect(db.events).toEqual([expect.objectContaining({ type: 'SUPPRESSION_REMOVED', code: 'MANUAL' })]);
  });
});

describe('GET /api/outreach/first-message-preview', () => {
  it('renderiza o modelo com os dados do tenant, contato e consentimento e checa a conformidade', async () => {
    const db = seed(ENABLED_OUTREACH);
    db.consents.push({ id: 'k1', tenantId: 't1', contactId: CONTACT_ID, legalBasis: 'CONSENT', sourceType: 'DIRECT', source: 'formulário do site', revokedAt: null, createdAt: NOW });
    const response = await request(buildApp('AGENT')).get('/api/outreach/first-message-preview').query({ contactId: CONTACT_ID, instanceId: 'i1', motivo: 'você pediu uma simulação' });
    expect(response.status).toBe(200);
    expect(response.body.data.text).toBe(
      'Olá Maria, aqui é Ana, da ACME Crédito (CNPJ 00.000.000/0001-00), correspondente bancário do Banco X. Estou falando com você porque você pediu uma simulação. Recebemos seu contato por formulário do site. Se não quiser receber nossas mensagens, responda SAIR.'
    );
    expect(response.body.data.compliance).toEqual({ compliant: true, missing: [], unresolved: [] });
    const missing = await request(buildApp()).get('/api/outreach/first-message-preview').query({ contactId: CONTACT_ID });
    expect(missing.body.data.compliance).toMatchObject({ compliant: false, unresolved: ['motivo'] });
    expect((await request(buildApp()).get('/api/outreach/first-message-preview')).status).toBe(400);
  });
});

describe('/api/contacts/:id/consents e PATCH INSS', () => {
  const consentBody = {
    legalBasis: 'CONSENT',
    sourceType: 'DIRECT',
    source: 'ligação gravada',
    collectedAt: '2026-11-24T13:00:00.000Z',
    consentText: 'Aceito receber mensagens da ACME pelo WhatsApp.',
  };

  it('valida, grava e lista consentimentos', async () => {
    seed();
    expect((await request(buildApp('AGENT')).post(`/api/contacts/${CONTACT_ID}/consents`).send({ ...consentBody, source: '' })).status).toBe(400);
    expect((await request(buildApp('AGENT')).post(`/api/contacts/${CONTACT_ID}/consents`).send({ ...consentBody, collectedAt: '2027-01-01T00:00:00Z' })).status).toBe(400);
    const created = await request(buildApp('AGENT')).post(`/api/contacts/${CONTACT_ID}/consents`).send(consentBody);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ legalBasis: 'CONSENT', recordedById: 'user-1', validForFirstContact: true, optOutCleared: false });
    const list = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(list.body.data).toMatchObject({ items: [expect.objectContaining({ id: created.body.data.id })], firstContactAllowedByConsent: true, isInssBeneficiary: false });
    expect((await request(buildApp()).get('/api/contacts/ckcontact000000000000999/consents')).status).toBe(404);
  });

  it('o consentimento registrado pela tela guarda o telefone principal do momento e deixa de valer se ele mudar', async () => {
    const db = seed();
    const created = await request(buildApp('AGENT')).post(`/api/contacts/${CONTACT_ID}/consents`).send(consentBody);
    expect(created.status).toBe(201);
    expect(db.consents[0]).toMatchObject({ phoneHash: fingerprintPhone('+5511988887777')!.hash, phoneLast4: '7777' });
    expect(created.body.data).toMatchObject({ phoneLast4: '7777', validForFirstContact: true });
    // O hash não sai na API: só o final do número.
    expect(JSON.stringify(created.body)).not.toContain(fingerprintPhone('+5511988887777')!.hash);

    // O telefone principal muda (pelo CRM ou porque o contato de um vínculo venceu).
    db.contacts[0]!.primaryPhone = '+5511977776666';
    const list = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(list.body.data).toMatchObject({
      activeConsentId: null,
      firstContactAllowedByConsent: false,
      consentForAnotherPhone: true,
      primaryPhoneLast4: '6666',
      items: [expect.objectContaining({ id: created.body.data.id, active: true, phoneLast4: '7777', validForCurrentPhone: false, validForFirstContact: false })],
    });

    // Um novo aceite, agora para o telefone atual, volta a liberar.
    const again = await request(buildApp('AGENT')).post(`/api/contacts/${CONTACT_ID}/consents`).send(consentBody);
    expect(again.status).toBe(201);
    const after = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(after.body.data).toMatchObject({ activeConsentId: again.body.data.id, firstContactAllowedByConsent: true, consentForAnotherPhone: false });
  });

  it('consentimento antigo (sem telefone registrado) continua valendo para o contato; contato sem telefone não recebe aceite novo', async () => {
    const db = seed();
    db.consents.push({
      id: 'legado',
      tenantId: 't1',
      contactId: CONTACT_ID,
      legalBasis: 'CONSENT',
      sourceType: 'DIRECT',
      source: 'formulário do site',
      collectedAt: new Date(NOW.getTime() - 86_400_000),
      consentText: 'Aceito receber mensagens da ACME pelo WhatsApp.',
      revokedAt: null,
      createdAt: new Date(NOW.getTime() - 86_400_000),
    });
    db.contacts[0]!.primaryPhone = '+5511977776666';
    const list = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(list.body.data).toMatchObject({
      activeConsentId: 'legado',
      firstContactAllowedByConsent: true,
      consentForAnotherPhone: false,
      items: [expect.objectContaining({ id: 'legado', phoneLast4: null, validForCurrentPhone: true, validForFirstContact: true })],
    });

    db.contacts[0]!.primaryPhone = null;
    const refused = await request(buildApp('AGENT')).post(`/api/contacts/${CONTACT_ID}/consents`).send(consentBody);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'CONTACT_PHONE_REQUIRED' } });
    expect(db.consents).toHaveLength(1);
  });

  it('opt-out só é revertido com acknowledgeOptOutReversal=true (409 CONTACT_OPTED_OUT sem ele)', async () => {
    const db = seed();
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: fingerprintPhone('+5511988887777')!.hash, phoneLast4: '7777', reason: 'OPT_OUT', createdAt: new Date(NOW.getTime() - 2 * 3_600_000) });
    const refused = await request(buildApp()).post(`/api/contacts/${CONTACT_ID}/consents`).send(consentBody);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ success: false, error: { code: 'CONTACT_OPTED_OUT', details: { requiredField: 'acknowledgeOptOutReversal' } } });
    expect(db.suppressions).toHaveLength(1);
    const accepted = await request(buildApp()).post(`/api/contacts/${CONTACT_ID}/consents`).send({ ...consentBody, acknowledgeOptOutReversal: true });
    expect(accepted.status).toBe(201);
    expect(accepted.body.data.optOutCleared).toBe(true);
    expect(db.suppressions).toHaveLength(0);
  });

  it('PATCH /api/contacts/:id aceita isInssBeneficiary e inssBenefitGrantedAt', async () => {
    const db = seed();
    storage.updateContact.mockResolvedValue({ id: CONTACT_ID, name: 'Maria Souza' });
    const response = await request(buildApp('AGENT'))
      .patch(`/api/contacts/${CONTACT_ID}`)
      .send({ isInssBeneficiary: true, inssBenefitGrantedAt: '2026-05-01T00:00:00.000Z' });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: CONTACT_ID, isInssBeneficiary: true, inssBenefitGrantedAt: '2026-05-01T00:00:00.000Z' });
    expect(db.contacts[0]).toMatchObject({ isInssBeneficiary: true, inssBenefitGrantedAt: new Date('2026-05-01T00:00:00.000Z') });
    const invalid = await request(buildApp()).patch(`/api/contacts/${CONTACT_ID}`).send({ isInssBeneficiary: 'sim' });
    expect(invalid.status).toBe(400);
    const plain = await request(buildApp()).patch(`/api/contacts/${CONTACT_ID}`).send({ name: 'Maria' });
    expect(plain.body.data).toEqual({ id: CONTACT_ID, name: 'Maria Souza' });
  });
});

describe('base legal: legítimo interesse dos leads do Margens', () => {
  const REFERENCE = 'Parecer jurídico 2026/11 — abordagem de leads do Margens';
  const body = (legitimateInterest: Record<string, unknown>) => ({ legalBasis: { legitimateInterest } });
  const legitimateInterestRecord = (overrides: Record<string, unknown> = {}) => ({
    id: 'li-1',
    tenantId: 't1',
    contactId: CONTACT_ID,
    legalBasis: 'LEGITIMATE_INTEREST',
    sourceType: 'PARTNER',
    source: 'Margens (legítimo interesse) · vínculo vin_001 · convênio Governo de Teste [conv_go] · margem lida em 24/11/2026',
    collectedAt: NOW,
    consentText: 'Base legal: legítimo interesse (LGPD, art. 7º, IX) para o primeiro contato com lead encaminhado pelo Margens.',
    consentVersion: 'margens:legitimate-interest:v1',
    evidenceUrl: null,
    recordedById: null,
    phoneHash: fingerprintPhone('+5511988887777')!.hash,
    phoneLast4: '7777',
    revokedAt: null,
    createdAt: NOW,
    ...overrides,
  });

  it('só ADMIN liga; a referência do parecer é obrigatória; quem e quando ficam gravados e auditados', async () => {
    const db = seed();
    db.users.push({ id: 'user-1', tenantId: 't1', name: 'Ana Admin' });
    for (const role of ['AGENT', 'SUPERVISOR'] as const) {
      expect((await request(buildApp(role)).put('/api/outreach/settings').send(body({ enabled: true, reference: REFERENCE }))).status).toBe(403);
    }

    const missing = await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: true }));
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'LEGAL_OPINION_REFERENCE_REQUIRED' } });
    expect((await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: true, reference: '' }))).status).toBe(400);
    expect((await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: true, reference: 'x'.repeat(301) }))).status).toBe(400);
    // Quem/quando não vêm do corpo.
    expect((await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: true, reference: REFERENCE, enabledById: 'x' }))).status).toBe(400);
    expect((db.tenants[0]!.settings as Record<string, unknown>).outreach).toEqual({});
    expect(db.events).toEqual([]);

    const enabled = await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: true, reference: REFERENCE }));
    expect(enabled.status).toBe(200);
    expect(enabled.body.data.legalBasis.legitimateInterest).toEqual({
      enabled: true,
      reference: REFERENCE,
      enabledAt: NOW.toISOString(),
      enabledById: 'user-1',
      enabledByName: 'Ana Admin',
      disabledAt: null,
      disabledById: null,
      disabledByName: null,
    });
    expect(enabled.body.meta.defaults.legalBasis.legitimateInterest.enabled).toBe(false);
    expect((db.tenants[0]!.settings as { outreach: { legalBasis: unknown } }).outreach.legalBasis).toMatchObject({
      legitimateInterest: { enabled: true, reference: REFERENCE, enabledById: 'user-1' },
    });
    expect(db.events).toEqual([
      expect.objectContaining({
        type: 'SETTINGS_CHANGED',
        code: 'LEGITIMATE_INTEREST_ENABLED',
        contactId: null,
        details: {
          setting: 'legalBasis.legitimateInterest',
          changedById: 'user-1',
          changedAt: NOW.toISOString(),
          reference: REFERENCE,
          previousReference: null,
        },
      }),
    ]);

    // Qualquer papel lê (o atendente vê se está ligado); salvar de novo sem mudança não audita.
    const read = await request(buildApp('AGENT')).get('/api/outreach/settings');
    expect(read.body.data.legalBasis.legitimateInterest).toMatchObject({ enabled: true, reference: REFERENCE, enabledByName: 'Ana Admin' });
    await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: true, reference: REFERENCE }));
    expect(db.events).toHaveLength(1);

    const disabled = await request(buildApp()).put('/api/outreach/settings').send(body({ enabled: false }));
    expect(disabled.body.data.legalBasis.legitimateInterest).toMatchObject({ enabled: false, reference: REFERENCE, disabledById: 'user-1' });
    expect(db.events.at(-1)).toMatchObject({ type: 'SETTINGS_CHANGED', code: 'LEGITIMATE_INTEREST_DISABLED' });
  });

  it('consentimentos do contato: o registro de legítimo interesse aparece com rótulo próprio e só libera com a configuração ligada', async () => {
    const db = seed();
    db.consents.push(legitimateInterestRecord());
    const off = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(off.body.data).toMatchObject({
      items: [expect.objectContaining({ id: 'li-1', legalBasis: 'LEGITIMATE_INTEREST', margensLegitimateInterest: true, validForCurrentPhone: true, validForFirstContact: false })],
      firstContactAllowedByConsent: false,
      legitimateInterestEnabled: false,
      activeLegitimateInterestId: 'li-1',
      firstContactAllowedByLegitimateInterest: false,
    });

    db.tenants[0]!.settings = { outreach: { legalBasis: { legitimateInterest: { enabled: true, reference: REFERENCE } } } };
    const on = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(on.body.data).toMatchObject({ legitimateInterestEnabled: true, firstContactAllowedByLegitimateInterest: true });

    // Telefone principal trocado: o registro aparece, mas não vale para o número atual.
    db.contacts[0]!.primaryPhone = '+5511977776666';
    const moved = await request(buildApp('AGENT')).get(`/api/contacts/${CONTACT_ID}/consents`);
    expect(moved.body.data).toMatchObject({
      items: [expect.objectContaining({ id: 'li-1', validForCurrentPhone: false })],
      activeLegitimateInterestId: null,
      firstContactAllowedByLegitimateInterest: false,
    });
  });

  it('opt-out e denúncia informados pelo operador revogam também o legítimo interesse do número', async () => {
    for (const reason of ['OPT_OUT', 'COMPLAINT'] as const) {
      const db = seed();
      db.consents.push(legitimateInterestRecord());
      const response = await request(buildApp('AGENT')).post('/api/outreach/suppressions').send({ phone: '11 98888-7777', reason });
      expect(response.status).toBe(201);
      expect(response.body.data).toMatchObject({ reason, consentsRevoked: 1 });
      expect(db.consents[0]).toMatchObject({ legalBasis: 'LEGITIMATE_INTEREST', revokedAt: expect.any(Date) });
    }
  });
});

import express, { type RequestHandler } from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from '../../services/integrations/margens/__tests__/fake-prisma';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { errorHandler } from '../../middleware/error-handler';
import { contactSimulationsRouter, creditSimulationsRouter } from '../credit-simulations';

type Role = 'ADMIN' | 'SUPERVISOR' | 'AGENT';
type Session = { role?: Role; tenantId?: string; name?: string };

const openServers: http.Server[] = [];

/**
 * Sobe o app numa porta que nenhum outro arquivo de teste consegue usar (o mesmo cuidado de margens.routes.spec.ts:
 * a suíte roda arquivos em paralelo e `request(app)` escuta em "::" e conecta em 127.0.0.1).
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

const buildApp = async ({ role = 'AGENT', tenantId = 't1', name = 'Ana Atendente' }: Session = {}): Promise<http.Server> => {
  const app = express();
  app.use(express.json());
  const withUser: RequestHandler = (req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = {
      id: `user-${tenantId}-${role.toLowerCase()}`,
      tenantId,
      email: 'u@exemplo.com',
      name,
      role,
      isActive: true,
      permissions: [],
    };
    next();
  };
  app.use('/api/contacts', withUser, contactSimulationsRouter);
  app.use('/api/credit-simulations', withUser, creditSimulationsRouter);
  app.use(errorHandler as unknown as express.ErrorRequestHandler);
  return listenIsolated(app);
};

/** A rota exige id de contato em formato cuid/uuid. */
const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';

const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

/** Dados sintéticos: nenhum nome, CPF ou telefone real. */
const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  db.contacts.push(
    { id: C1, tenantId: 't1', fullName: 'Pessoa Sintética Um', deceasedAt: null, isBlocked: false },
    { id: C2, tenantId: 't2', fullName: 'Pessoa Sintética Dois', deceasedAt: null, isBlocked: false }
  );
  db.vinculos.push(
    { id: 'v1', tenantId: 't1', contactId: C1, source: 'margens', externalId: 'vin_001', orgSeen: 'PREF. MARINGA-PR', suppressedAt: null, suppressionReason: null },
    { id: 'v2', tenantId: 't2', contactId: C2, source: 'margens', externalId: 'vin_900', orgSeen: 'Órgão dois', suppressedAt: null, suppressionReason: null }
  );
  db.margins.push(
    { id: 'm1', tenantId: 't1', vinculoId: 'v1', product: 'PAYROLL_LOAN', availableCents: 100_000, availability: 'AVAILABLE', observedAt: daysAgo(3) },
    { id: 'm2', tenantId: 't1', vinculoId: 'v1', product: 'CREDIT_CARD', availableCents: 25_000, availability: 'AVAILABLE', observedAt: daysAgo(3), sourceOrigin: 'https://www.www1.consignet.com.br' },
    { id: 'm3', tenantId: 't2', vinculoId: 'v2', product: 'PAYROLL_LOAN', availableCents: 80_000, availability: 'AVAILABLE', observedAt: daysAgo(3) }
  );
  db.leads.push({ id: 'lead-1', tenantId: 't1', contactId: C1, stage: 'contato' });
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

const SIMULATIONS = `/api/contacts/${C1}/vinculos/v1/simulations`;
const RATE_TABLES = '/api/credit-simulations/rate-tables';
const body = (overrides: Record<string, unknown> = {}) => ({ product: 'PAYROLL_LOAN', installmentCents: 35_000, termMonths: 84, monthlyRateBps: 180, ...overrides });
const table = (overrides: Record<string, unknown> = {}) => ({ name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96, ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  seed();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(openServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('POST /api/contacts/:contactId/vinculos/:vinculoId/simulations', () => {
  it('201 com o resultado calculado no servidor, a margem usada, o autor e o aviso do que não está incluído', async () => {
    const response = await request(await buildApp()).post(SIMULATIONS).send(body());

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      success: true,
      data: {
        id: expect.any(String),
        contactId: C1,
        vinculoId: 'v1',
        leadId: 'lead-1',
        product: 'PAYROLL_LOAN',
        installmentCents: 35_000,
        termMonths: 84,
        monthlyRateBps: 180,
        releasedCents: 1_509_952,
        totalPaidCents: 2_940_000,
        totalInterestCents: 1_430_048,
        margin: { availableCents: 100_000, observedAt: expect.any(String), stale: false, staleAfterDays: 30 },
        rateTable: null,
        bank: null,
        createdBy: { id: 'user-t1-agent', name: 'Ana Atendente' },
        createdAt: expect.any(String),
      },
      meta: { disclaimer: expect.stringContaining('IOF') },
    });
    expect(state.db.simulations).toHaveLength(1);
    // O retorno ao Margens sai junto, só com o vínculo simulado.
    expect(state.db.feedbackEvents.map((event) => [event.type, (event.payload as { vinculoIds: string[] }).vinculoIds])).toEqual([['simulation.created', ['vin_001']]]);
  });

  it('qualquer papel do tenant simula (AGENT, SUPERVISOR, ADMIN)', async () => {
    for (const role of ['AGENT', 'SUPERVISOR', 'ADMIN'] as const) {
      const response = await request(await buildApp({ role })).post(SIMULATIONS).send(body());
      expect({ role, status: response.status }).toEqual({ role, status: 201 });
    }
    expect(state.db.simulations).toHaveLength(3);
  });

  it('422 INSTALLMENT_ABOVE_MARGIN: o servidor bloqueia a parcela acima da margem livre, com a margem no detalhe', async () => {
    const response = await request(await buildApp()).post(SIMULATIONS).send(body({ installmentCents: 100_001 }));

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      success: false,
      error: {
        code: 'INSTALLMENT_ABOVE_MARGIN',
        message: 'A parcela passa da margem livre lida para este produto.',
        details: { installmentCents: 100_001, marginAvailableCents: 100_000 },
      },
    });
    expect(state.db.simulations).toHaveLength(0);
    expect(state.db.feedbackEvents).toHaveLength(0);
  });

  it('margem lida há mais de 30 dias: 201 com margin.stale = true', async () => {
    state.db.margins[0]!.observedAt = daysAgo(40);
    const response = await request(await buildApp()).post(SIMULATIONS).send(body());
    expect(response.status).toBe(201);
    expect(response.body.data.margin).toMatchObject({ stale: true, availableCents: 100_000 });
    expect(state.db.simulations[0]!.marginStale).toBe(true);
  });

  it('produto de cartão → 422; sem margem → 422; vínculo suprimido e óbito → 409', async () => {
    const app = await buildApp();
    const card = await request(app).post(SIMULATIONS).send(body({ product: 'CREDIT_CARD', installmentCents: 10_000 }));
    expect([card.status, card.body.error.code]).toEqual([422, 'PRODUCT_NOT_SUPPORTED']);
    expect(card.body.error.message).toContain('só o empréstimo consignado é simulado');

    state.db.margins[0]!.availability = 'BLOCKED';
    const noMargin = await request(app).post(SIMULATIONS).send(body());
    expect([noMargin.status, noMargin.body.error.code]).toEqual([422, 'MARGIN_UNAVAILABLE']);
    state.db.margins[0]!.availability = 'AVAILABLE';

    state.db.vinculos[0]!.suppressedAt = new Date();
    state.db.vinculos[0]!.suppressionReason = 'DO_NOT_CONTACT';
    const suppressed = await request(app).post(SIMULATIONS).send(body());
    expect([suppressed.status, suppressed.body.error.code]).toEqual([409, 'VINCULO_SUPPRESSED']);
    state.db.vinculos[0]!.suppressedAt = null;

    state.db.contacts[0]!.deceasedAt = new Date();
    const deceased = await request(app).post(SIMULATIONS).send(body());
    expect([deceased.status, deceased.body.error.code]).toEqual([409, 'CONTACT_DECEASED']);
    expect(state.db.simulations).toHaveLength(0);
  });

  it('tenant sempre respeitado: contato ou vínculo de outro tenant → 404, e nada é gravado', async () => {
    const other = await buildApp({ tenantId: 't2' });
    const foreignContact = await request(other).post(SIMULATIONS).send(body());
    expect(foreignContact.status).toBe(404);
    // Contato do próprio tenant com o vínculo de outro.
    const foreignVinculo = await request(other).post(`/api/contacts/${C2}/vinculos/v1/simulations`).send(body());
    expect(foreignVinculo.status).toBe(404);
    const ownApp = await buildApp();
    expect((await request(ownApp).post(`/api/contacts/${C1}/vinculos/v2/simulations`).send(body())).status).toBe(404);
    expect(state.db.simulations).toHaveLength(0);

    // O corpo não escolhe tenant, contato, vínculo nem resultado: campo a mais é recusado.
    for (const extra of [{ tenantId: 't2' }, { releasedCents: 9_999_999 }, { marginAvailableCents: 9_999_999 }, { contactId: C2 }]) {
      const response = await request(ownApp).post(SIMULATIONS).send(body(extra));
      expect({ extra, status: response.status }).toEqual({ extra, status: 400 });
    }
    expect(state.db.simulations).toHaveLength(0);
  });

  it('400 para entradas fora do formato: só inteiros dentro dos limites', async () => {
    const app = await buildApp();
    for (const invalid of [
      { installmentCents: 350.5 },
      { installmentCents: 0 },
      { installmentCents: '35000' },
      { installmentCents: 10_000_001 },
      { termMonths: 0 },
      { termMonths: 181 },
      { termMonths: 84.5 },
      { monthlyRateBps: -1 },
      { monthlyRateBps: 1_001 },
      { monthlyRateBps: 1.8 },
      { product: '' },
    ]) {
      const response = await request(app).post(SIMULATIONS).send(body(invalid));
      expect({ invalid, status: response.status, code: response.body.error?.code }).toEqual({ invalid, status: 400, code: 'VALIDATION_ERROR' });
    }
    const noRate = await request(app).post(SIMULATIONS).send({ product: 'PAYROLL_LOAN', installmentCents: 35_000, termMonths: 84 });
    expect([noRate.status, noRate.body.error.code]).toEqual([400, 'RATE_REQUIRED']);
    expect(state.db.simulations).toHaveLength(0);
  });

  it('com tabela de taxa: usa a taxa e o banco da tabela; prazo fora dela → 422; tabela de outro tenant → 404', async () => {
    const admin = await buildApp({ role: 'ADMIN' });
    const created = await request(admin).post(RATE_TABLES).send(table());
    const otherTenant = await request(await buildApp({ role: 'ADMIN', tenantId: 't2' })).post(RATE_TABLES).send(table({ name: 'Do outro tenant', monthlyRateBps: 150 }));
    const app = await buildApp();

    const ok = await request(app).post(SIMULATIONS).send({ product: 'PAYROLL_LOAN', installmentCents: 35_000, termMonths: 84, rateTableId: created.body.data.id });
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({ monthlyRateBps: 180, bank: 'Banco Exemplo', rateTable: { id: created.body.data.id, name: 'Tabela Normal' }, releasedCents: 1_509_952 });

    const term = await request(app).post(SIMULATIONS).send({ product: 'PAYROLL_LOAN', installmentCents: 35_000, termMonths: 120, rateTableId: created.body.data.id });
    expect([term.status, term.body.error.code, term.body.error.details]).toEqual([422, 'TERM_OUTSIDE_RATE_TABLE', { termMonths: 120, minTermMonths: 12, maxTermMonths: 96 }]);

    const changed = await request(app).post(SIMULATIONS).send(body({ monthlyRateBps: 170, rateTableId: created.body.data.id }));
    expect([changed.status, changed.body.error.code, changed.body.error.details]).toEqual([409, 'RATE_TABLE_CHANGED', { monthlyRateBps: 180 }]);

    const foreign = await request(app).post(SIMULATIONS).send({ product: 'PAYROLL_LOAN', installmentCents: 35_000, termMonths: 84, rateTableId: otherTenant.body.data.id });
    expect([foreign.status, foreign.body.error.code]).toEqual([404, 'RATE_TABLE_NOT_FOUND']);
    expect(state.db.simulations).toHaveLength(1);
  });

  it('é imutável: não existe rota de alteração nem de exclusão da simulação', async () => {
    const app = await buildApp({ role: 'ADMIN' });
    const created = await request(app).post(SIMULATIONS).send(body());
    const id = created.body.data.id as string;
    for (const path of [`${SIMULATIONS}/${id}`, `/api/contacts/${C1}/simulations/${id}`]) {
      for (const method of ['put', 'patch', 'delete'] as const) {
        const response = await request(app)[method](path).send(body({ installmentCents: 1 }));
        expect({ path, method, status: response.status }).toEqual({ path, method, status: 404 });
      }
    }
    expect(state.db.simulations[0]).toMatchObject({ id, installmentCents: 35_000 });
  });
});

describe('GET /api/contacts/:contactId/simulations', () => {
  it('lista as simulações do contato e filtra por vínculo, da mais nova para a mais antiga', async () => {
    state.db.vinculos.push({ id: 'v1b', tenantId: 't1', contactId: C1, source: 'margens', externalId: 'vin_002', suppressedAt: null, suppressionReason: null });
    state.db.margins.push({ id: 'm9', tenantId: 't1', vinculoId: 'v1b', product: 'PAYROLL_LOAN', availableCents: 60_000, availability: 'AVAILABLE', observedAt: daysAgo(2) });
    const app = await buildApp();
    await request(app).post(SIMULATIONS).send(body());
    await new Promise((resolve) => setTimeout(resolve, 5));
    await request(app).post(`/api/contacts/${C1}/vinculos/v1b/simulations`).send(body({ installmentCents: 20_000 }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await request(app).post(SIMULATIONS).send(body({ installmentCents: 50_000 }));

    const all = await request(app).get(`/api/contacts/${C1}/simulations`);
    expect(all.status).toBe(200);
    expect(all.body.data.items.map((item: { vinculoId: string; installmentCents: number }) => [item.vinculoId, item.installmentCents])).toEqual([
      ['v1', 50_000],
      ['v1b', 20_000],
      ['v1', 35_000],
    ]);
    const filtered = await request(app).get(`/api/contacts/${C1}/simulations?vinculoId=v1b`);
    expect(filtered.body.data.items.map((item: { installmentCents: number }) => item.installmentCents)).toEqual([20_000]);
    expect((await request(app).get(`/api/contacts/${C1}/simulations?limit=1`)).body.data.items).toHaveLength(1);
    for (const query of ['limit=0', 'limit=101', 'limit=abc']) {
      expect((await request(app).get(`/api/contacts/${C1}/simulations?${query}`)).status).toBe(400);
    }
  });

  it('tenant sempre respeitado: contato de outro tenant → 404; cada tenant só vê as suas', async () => {
    await request(await buildApp()).post(SIMULATIONS).send(body());
    const other = await buildApp({ tenantId: 't2' });
    expect((await request(other).get(`/api/contacts/${C1}/simulations`)).status).toBe(404);
    const own = await request(other).get(`/api/contacts/${C2}/simulations`);
    expect([own.status, own.body.data.items]).toEqual([200, []]);
    // Mesmo pedindo o vínculo de outro tenant pelo filtro, nada vaza.
    expect((await request(other).get(`/api/contacts/${C2}/simulations?vinculoId=v1`)).body.data.items).toEqual([]);
  });
});

describe('tabelas de taxa (/api/credit-simulations/rate-tables)', () => {
  it('ADMIN cria, altera, desativa e apaga; a lista vem por nome', async () => {
    const admin = await buildApp({ role: 'ADMIN' });
    const created = await request(admin).post(RATE_TABLES).send(table());
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({
      id: expect.any(String),
      name: 'Tabela Normal',
      bank: 'Banco Exemplo',
      monthlyRateBps: 180,
      minTermMonths: 12,
      maxTermMonths: 96,
      isActive: true,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(state.db.rateTables[0]).toMatchObject({ tenantId: 't1', createdById: 'user-t1-admin', updatedById: 'user-t1-admin' });
    const second = await request(admin).post(RATE_TABLES).send(table({ name: 'A primeira da lista', bank: '   ', monthlyRateBps: 0 }));
    expect(second.body.data).toMatchObject({ bank: null, monthlyRateBps: 0 });

    const id = created.body.data.id as string;
    const patched = await request(admin).patch(`${RATE_TABLES}/${id}`).send({ monthlyRateBps: 175, maxTermMonths: 84, isActive: false });
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({ name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 175, minTermMonths: 12, maxTermMonths: 84, isActive: false });
    expect((await request(admin).patch(`${RATE_TABLES}/${id}`).send({ bank: null })).body.data.bank).toBeNull();

    const list = await request(admin).get(RATE_TABLES);
    expect(list.body.data.items.map((item: { name: string; isActive: boolean }) => [item.name, item.isActive])).toEqual([
      ['A primeira da lista', true],
      ['Tabela Normal', false],
    ]);
    expect(list.body.meta.limits).toMatchObject({ maxTermMonths: 180, maxMonthlyRateBps: 1_000 });

    expect((await request(admin).delete(`${RATE_TABLES}/${id}`)).status).toBe(204);
    expect((await request(admin).delete(`${RATE_TABLES}/${id}`)).status).toBe(404);
    expect(state.db.rateTables.map((row) => row.name)).toEqual(['A primeira da lista']);
  });

  it('escrita só para ADMIN: SUPERVISOR e AGENT recebem 403 em criar, alterar e apagar', async () => {
    const created = await request(await buildApp({ role: 'ADMIN' })).post(RATE_TABLES).send(table());
    const id = created.body.data.id as string;
    for (const role of ['SUPERVISOR', 'AGENT'] as const) {
      const app = await buildApp({ role });
      expect({ role, status: (await request(app).post(RATE_TABLES).send(table({ name: 'Outra' }))).status }).toEqual({ role, status: 403 });
      expect({ role, status: (await request(app).patch(`${RATE_TABLES}/${id}`).send({ monthlyRateBps: 1 })).status }).toEqual({ role, status: 403 });
      expect({ role, status: (await request(app).delete(`${RATE_TABLES}/${id}`)).status }).toEqual({ role, status: 403 });
    }
    expect(state.db.rateTables).toHaveLength(1);
    expect(state.db.rateTables[0]).toMatchObject({ monthlyRateBps: 180 });
  });

  it('leitura para todos do tenant: o atendente só vê as tabelas ativas; o ADMIN vê todas', async () => {
    const admin = await buildApp({ role: 'ADMIN' });
    await request(admin).post(RATE_TABLES).send(table());
    await request(admin).post(RATE_TABLES).send(table({ name: 'Desativada', isActive: false }));

    for (const role of ['AGENT', 'SUPERVISOR'] as const) {
      const response = await request(await buildApp({ role })).get(RATE_TABLES);
      expect(response.status).toBe(200);
      expect(response.body.data.items.map((item: { name: string }) => item.name)).toEqual(['Tabela Normal']);
    }
    expect((await request(admin).get(RATE_TABLES)).body.data.items).toHaveLength(2);
  });

  it('tenant sempre respeitado: outro tenant não lista, não altera e não apaga; o nome pode se repetir entre tenants', async () => {
    const created = await request(await buildApp({ role: 'ADMIN' })).post(RATE_TABLES).send(table());
    const id = created.body.data.id as string;
    const other = await buildApp({ role: 'ADMIN', tenantId: 't2' });

    expect((await request(other).get(RATE_TABLES)).body.data.items).toEqual([]);
    expect((await request(other).patch(`${RATE_TABLES}/${id}`).send({ monthlyRateBps: 1 })).status).toBe(404);
    expect((await request(other).delete(`${RATE_TABLES}/${id}`)).status).toBe(404);
    expect(state.db.rateTables[0]).toMatchObject({ tenantId: 't1', monthlyRateBps: 180 });
    // O corpo não escolhe o tenant.
    expect((await request(other).post(RATE_TABLES).send(table({ tenantId: 't1' }))).status).toBe(400);
    const sameName = await request(other).post(RATE_TABLES).send(table());
    expect(sameName.status).toBe(201);
    expect(state.db.rateTables.map((row) => row.tenantId)).toEqual(['t1', 't2']);
  });

  it('valida: nome obrigatório e único no tenant (409), taxa e prazos inteiros dentro dos limites, mínimo ≤ máximo', async () => {
    const admin = await buildApp({ role: 'ADMIN' });
    const first = await request(admin).post(RATE_TABLES).send(table());
    const other = await request(admin).post(RATE_TABLES).send(table({ name: 'Outra tabela' }));

    const duplicate = await request(admin).post(RATE_TABLES).send(table({ name: '  Tabela Normal ' }));
    expect([duplicate.status, duplicate.body.error.code]).toEqual([409, 'RATE_TABLE_NAME_TAKEN']);
    const renamed = await request(admin).patch(`${RATE_TABLES}/${other.body.data.id}`).send({ name: 'Tabela Normal' });
    expect([renamed.status, renamed.body.error.code]).toEqual([409, 'RATE_TABLE_NAME_TAKEN']);
    // Regravar o próprio nome não é conflito.
    expect((await request(admin).patch(`${RATE_TABLES}/${first.body.data.id}`).send({ name: 'Tabela Normal' })).status).toBe(200);

    for (const invalid of [
      { name: '' },
      { name: 'x'.repeat(121) },
      { monthlyRateBps: 1.8 },
      { monthlyRateBps: -1 },
      { monthlyRateBps: 1_001 },
      { minTermMonths: 0 },
      { maxTermMonths: 181 },
      { minTermMonths: 97 },
      { isActive: 'sim' },
      { desconhecido: true },
    ]) {
      const response = await request(admin).post(RATE_TABLES).send(table({ name: 'Nova', ...invalid }));
      expect({ invalid, status: response.status }).toEqual({ invalid, status: 400 });
    }
    // Na alteração, o intervalo é conferido com o que já está gravado (12–96).
    expect((await request(admin).patch(`${RATE_TABLES}/${first.body.data.id}`).send({ minTermMonths: 97 })).status).toBe(400);
    expect((await request(admin).patch(`${RATE_TABLES}/${first.body.data.id}`).send({ maxTermMonths: 11 })).status).toBe(400);
    expect((await request(admin).patch(`${RATE_TABLES}/${first.body.data.id}`).send({})).status).toBe(400);
    expect(state.db.rateTables).toHaveLength(2);
    expect(state.db.rateTables[0]).toMatchObject({ minTermMonths: 12, maxTermMonths: 96 });
  });

  it('apagar a tabela não apaga nem altera as simulações feitas com ela (o nome e o banco ficam copiados)', async () => {
    const admin = await buildApp({ role: 'ADMIN' });
    const created = await request(admin).post(RATE_TABLES).send(table());
    await request(admin).post(SIMULATIONS).send({ product: 'PAYROLL_LOAN', installmentCents: 35_000, termMonths: 84, rateTableId: created.body.data.id });
    expect((await request(admin).delete(`${RATE_TABLES}/${created.body.data.id}`)).status).toBe(204);

    const list = await request(admin).get(`/api/contacts/${C1}/simulations`);
    expect(list.body.data.items).toHaveLength(1);
    expect(list.body.data.items[0]).toMatchObject({ rateTable: { name: 'Tabela Normal' }, bank: 'Banco Exemplo', monthlyRateBps: 180 });
  });
});

describe('Cartão Benefício — Saque com catálogo publicado da Fatorcard', () => {
  const optionsPath = `${SIMULATIONS}/fatorcard-options`;
  const potentialPath = '/api/credit-simulations/fatorcard/potential';
  const maringaOption = {
    id: 'mga-normal-72',
    agreementId: 'PREF_MARINGA',
    agreementName: 'Prefeitura de Maringá',
    table: 'Normal',
    monthlyRateBps: 430.123456,
    termMonths: 72,
    coefficient: 0.04743059613347606,
    firstDueDate: '2099-01-10',
    validFrom: '2020-01-01',
    validTo: '2098-12-31',
    minimumReleasedCents: 50_000,
  };
  const goianiaOption = {
    ...maringaOption,
    id: 'gyn-normal-72',
    agreementId: 'PREF_GOIANIA',
    agreementName: 'Prefeitura de Goiânia',
    monthlyRateBps: 550,
    coefficient: 0.05976763309197055,
  };
  const stubCatalog = (changes: Record<string, unknown> = {}) => {
    const fetch = vi.fn(async (url: URL) => new Response(JSON.stringify({
      source: 'database',
      catalogVersion: 40,
      calculationVersion: 'fatorcard-benefit-v1',
      simulationDate: url.searchParams.get('date'),
      options: [maringaOption, goianiaOption],
      ...changes,
    })));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  const selection = (preview: { catalogVersion: number; simulationDate: string }, optionId: string, installmentCents = 25_000) => ({
    product: 'BENEFIT_WITHDRAWAL',
    installmentCents,
    termMonths: 72,
    fatorcard: {
      optionId,
      catalogVersion: preview.catalogVersion,
      simulationDate: preview.simulationDate,
    },
  });

  it('consulta apenas opções de Maringá, usa margem antiga identificada e grava condição imutável', async () => {
    state.db.vinculos[0]!.convenioId = 'maringa-prefeitura';
    const fetch = stubCatalog();
    const server = await buildApp();
    const preview = await request(server).get(optionsPath);
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({
      product: 'BENEFIT_WITHDRAWAL',
      margin: { availableCents: 25_000, availability: 'AVAILABLE' },
      options: [maringaOption],
    });
    const saved = await request(server).post(SIMULATIONS).send(selection(preview.body.data, maringaOption.id));
    expect(saved.status).toBe(201);
    const releasedCents = Math.round(25_000 / maringaOption.coefficient);
    expect(saved.body.data).toMatchObject({
      product: 'BENEFIT_WITHDRAWAL',
      margin: { availableCents: 25_000, availability: 'AVAILABLE' },
      releasedCents,
      monthlyRateBps: 430.123456,
      totalInterestCents: null,
      totalCostCents: 25_000 * 72 - releasedCents,
      fatorcard: {
        optionId: maringaOption.id,
        table: 'Normal',
        catalogVersion: 40,
        calculationVersion: 'fatorcard-benefit-v1',
        marginProduct: 'CREDIT_CARD',
        coefficient: maringaOption.coefficient,
      },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const url = fetch.mock.calls[0]![0];
    expect(url.pathname).toBe('/api/public/benefit-simulation-rates');
    expect([...url.searchParams.keys()]).toEqual(['date']);
    expect(state.db.feedbackEvents[0]).toMatchObject({
      type: 'simulation.created',
      payload: { vinculoIds: ['vin_001'], simulation: { marginAvailability: 'AVAILABLE', product: 'BENEFIT_WITHDRAWAL', monthlyRateBps: 430 } },
    });
  });

  it('preserva margem bloqueada positiva de Goiânia e bloqueia mudança de condição entre consulta e gravação', async () => {
    state.db.vinculos[0]!.convenioId = 'goiania-prefeitura';
    state.db.margins.push({
      id: 'saque', vinculoId: 'v1', tenantId: 't1', product: 'BENEFIT_WITHDRAWAL',
      availableCents: 31_000, availability: 'BLOCKED', observedAt: daysAgo(35),
    });
    stubCatalog();
    const server = await buildApp();
    const preview = (await request(server).get(optionsPath)).body.data;
    expect(preview.margin).toMatchObject({ availableCents: 31_000, availability: 'BLOCKED', stale: true });
    const input = selection(preview, goianiaOption.id);
    const changed = await request(server).post(SIMULATIONS).send({
      ...input, fatorcard: { ...input.fatorcard, marginAvailability: 'AVAILABLE' },
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('MARGIN_CHANGED');
    const saved = await request(server).post(SIMULATIONS).send({
      ...input, fatorcard: { ...input.fatorcard, marginAvailability: 'BLOCKED' },
    });
    expect(saved.status).toBe(201);
    expect(saved.body.data.margin.availability).toBe('BLOCKED');
    expect(state.db.feedbackEvents[0]).toMatchObject({ payload: { simulation: { marginAvailability: 'BLOCKED' } } });
  });

  it('recusa tabela de outro convênio, versão antiga, valor abaixo do mínimo e fonte sem publicação', async () => {
    state.db.vinculos[0]!.convenioId = 'maringa-prefeitura';
    stubCatalog();
    const server = await buildApp();
    const preview = (await request(server).get(optionsPath)).body.data;
    const wrongAgreement = await request(server).post(SIMULATIONS).send(selection(preview, goianiaOption.id));
    expect(wrongAgreement.body.error.code).toBe('FATORCARD_OPTION_INVALID');
    const wrongVersion = await request(server).post(SIMULATIONS).send(selection({ ...preview, catalogVersion: 39 }, maringaOption.id));
    expect(wrongVersion.status).toBe(409);
    expect(wrongVersion.body.error.code).toBe('FATORCARD_CATALOG_CHANGED');
    const tooLow = await request(server).post(SIMULATIONS).send(selection(preview, maringaOption.id, 1));
    expect(tooLow.body.error.code).toBe('BELOW_MINIMUM');
    stubCatalog({ source: 'fallback' });
    const unavailable = await request(server).get(optionsPath);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error.code).toBe('FATORCARD_CATALOG_UNAVAILABLE');
    expect(state.db.simulations).toHaveLength(0);
  });

  it('mantém escopo do tenant e não interpreta cartão genérico como saque de Goiânia', async () => {
    state.db.vinculos[0]!.convenioId = 'goiania-prefeitura';
    const fetch = stubCatalog();
    const wrongTenant = await request(await buildApp({ tenantId: 't2' })).get(optionsPath);
    expect(wrongTenant.status).toBe(404);
    const noMargin = await request(await buildApp()).get(optionsPath);
    expect(noMargin.status).toBe(422);
    expect(noMargin.body.error.code).toBe('MARGIN_UNAVAILABLE');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reconhece o cartão genérico legado de Maringá apenas para o órgão e portal de origem esperados', async () => {
    const vinculo = state.db.vinculos[0]!;
    vinculo.convenioId = 'maringa-prefeitura';
    vinculo.orgSeen = 'Maringá Prev';
    const server = await buildApp();
    expect((await request(server).get(optionsPath)).body.error.code).toBe('MARGIN_UNAVAILABLE');
    vinculo.orgSeen = 'PREF. MARINGÁ-PR';
    state.db.margins[1]!.sourceOrigin = 'https://portal.example.test';
    expect((await request(server).get(optionsPath)).body.error.code).toBe('MARGIN_UNAVAILABLE');
  });

  it('estima um cenário por lead e mantém os subtotais disponível e bloqueado separados', async () => {
    stubCatalog();
    const bond = (id: string, convenioId: string, availability: string, availableCents: number) => ({
      id, source: 'margens', convenioId, orgSeen: 'Órgão sintético', suppressedAt: null, suppressionReason: null,
      margins: [{ product: 'BENEFIT_WITHDRAWAL', availability, availableCents, observedAt: daysAgo(40) }],
    });
    const readLeads = vi.spyOn(state.prisma.lead, 'findMany').mockResolvedValue([
      { id: 'l1', contact: { tenantId: 't1', deceasedAt: null, vinculos: [
        bond('v1', 'maringa-prefeitura', 'AVAILABLE', 25_000),
        bond('v2', 'goiania-prefeitura', 'BLOCKED', 90_000),
      ] } },
      { id: 'l2', contact: { tenantId: 't1', deceasedAt: null, vinculos: [
        bond('v3', 'goiania-prefeitura', 'BLOCKED', 31_000),
      ] } },
      { id: 'l3', contact: { tenantId: 't1', deceasedAt: null, vinculos: [
        bond('v4', 'maringa-prefeitura', 'AVAILABLE', 42),
      ] } },
    ]);
    const estimated = await request(await buildApp()).get(potentialPath);
    expect(estimated.status).toBe(200);
    const availableReleased = Math.round(25_000 / maringaOption.coefficient);
    expect(estimated.body.data).toMatchObject({
      totalLeads: 3,
      simulatedLeads: 2,
      excludedLeads: 1,
      staleLeads: 2,
      releasedCents: availableReleased,
      exclusions: { BELOW_MINIMUM: 1 },
      groups: {
        available: { simulatedLeads: 1, marginCents: 25_000, releasedCents: availableReleased },
        blocked: { simulatedLeads: 1, marginCents: 31_000, releasedCents: Math.round(31_000 / goianiaOption.coefficient) },
      },
    });
    expect(readLeads).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 't1', contact: { tenantId: 't1' } },
    }));
    expect(state.db.simulations).toHaveLength(0);
  });
});

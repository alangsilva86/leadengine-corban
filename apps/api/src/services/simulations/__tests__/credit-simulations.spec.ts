import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from '../../integrations/margens/__tests__/fake-prisma';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { logger } from '../../../config/logger';
import { readFeedbackPage } from '../../integrations/margens/feedback';
import {
  CreditSimulationBlockedError,
  createCreditSimulation,
  listCreditSimulations,
  resolveSimulationBasis,
  serializeCreditSimulation,
} from '../credit-simulations';

/** Dados sintéticos: nenhum nome, CPF ou telefone real. */
const NOW = new Date('2027-03-20T15:00:00.000Z');
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const AUTHOR = { id: 'user-1', name: 'Ana Atendente' };

const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  db.contacts.push(
    { id: 'c1', tenantId: 't1', fullName: 'Pessoa Sintética Um', primaryPhone: '+5562991110001', deceasedAt: null, isBlocked: false },
    { id: 'c2', tenantId: 't2', fullName: 'Pessoa Sintética Dois', primaryPhone: '+5562991110002', deceasedAt: null, isBlocked: false }
  );
  db.vinculos.push(
    { id: 'v1', tenantId: 't1', contactId: 'c1', source: 'margens', externalId: 'vin_001', suppressedAt: null, suppressionReason: null, observedAt: daysAgo(3) },
    { id: 'v1b', tenantId: 't1', contactId: 'c1', source: 'margens', externalId: 'vin_002', suppressedAt: null, suppressionReason: null, observedAt: daysAgo(3) },
    { id: 'v2', tenantId: 't2', contactId: 'c2', source: 'margens', externalId: 'vin_900', suppressedAt: null, suppressionReason: null, observedAt: daysAgo(3) }
  );
  db.margins.push(
    { id: 'm1', tenantId: 't1', vinculoId: 'v1', product: 'PAYROLL_LOAN', totalCents: 150_000, reservedCents: 50_000, availableCents: 100_000, availability: 'AVAILABLE', observedAt: daysAgo(3) },
    { id: 'm2', tenantId: 't1', vinculoId: 'v1', product: 'CREDIT_CARD', totalCents: 25_000, reservedCents: 0, availableCents: 25_000, availability: 'AVAILABLE', observedAt: daysAgo(3) },
    { id: 'm3', tenantId: 't1', vinculoId: 'v1b', product: 'PAYROLL_LOAN', totalCents: 90_000, reservedCents: 0, availableCents: 90_000, availability: 'AVAILABLE', observedAt: daysAgo(3) },
    { id: 'm4', tenantId: 't2', vinculoId: 'v2', product: 'PAYROLL_LOAN', totalCents: 80_000, reservedCents: 0, availableCents: 80_000, availability: 'AVAILABLE', observedAt: daysAgo(3) }
  );
  db.leads.push({ id: 'lead-1', tenantId: 't1', contactId: 'c1', stage: 'contato' });
  db.rateTables.push(
    { id: 'rt1', tenantId: 't1', name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96, isActive: true, createdAt: NOW, updatedAt: NOW },
    { id: 'rt-off', tenantId: 't1', name: 'Tabela Antiga', bank: null, monthlyRateBps: 210, minTermMonths: 12, maxTermMonths: 84, isActive: false, createdAt: NOW, updatedAt: NOW },
    { id: 'rt-t2', tenantId: 't2', name: 'Tabela do outro tenant', bank: 'Outro Banco', monthlyRateBps: 150, minTermMonths: 1, maxTermMonths: 120, isActive: true, createdAt: NOW, updatedAt: NOW }
  );
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

const input = (overrides: Record<string, unknown> = {}) => ({
  tenantId: 't1',
  contactId: 'c1',
  vinculoId: 'v1',
  product: 'PAYROLL_LOAN',
  installmentCents: 35_000,
  termMonths: 84,
  monthlyRateBps: 180,
  author: AUTHOR,
  now: NOW,
  ...overrides,
});

const expectBlocked = async (promise: Promise<unknown>, code: string, details?: Record<string, unknown>, status?: number) => {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(CreditSimulationBlockedError);
  const blocked = error as CreditSimulationBlockedError;
  expect(blocked.code).toBe(code);
  if (details) expect(blocked.details).toMatchObject(details);
  if (status) expect(blocked.status).toBe(status);
  return blocked;
};

beforeEach(() => {
  vi.clearAllMocks();
  seed();
});

describe('resolveSimulationBasis — regras de bloqueio (puras)', () => {
  const margin = (overrides: Record<string, unknown> = {}) => ({
    product: 'PAYROLL_LOAN',
    availableCents: 100_000,
    availability: 'AVAILABLE',
    observedAt: daysAgo(3),
    ...overrides,
  });
  const basis = (overrides: Record<string, unknown> = {}) =>
    resolveSimulationBasis({
      product: 'PAYROLL_LOAN',
      installmentCents: 35_000,
      contact: { deceasedAt: null },
      vinculo: { suppressedAt: null, suppressionReason: null },
      margins: [margin()],
      now: NOW,
      ...overrides,
    } as Parameters<typeof resolveSimulationBasis>[0]);
  const blocked = (overrides: Record<string, unknown>) => {
    try {
      basis(overrides);
    } catch (error) {
      return error as CreditSimulationBlockedError;
    }
    throw new Error('era para bloquear');
  };

  it('margem disponível e parcela dentro dela: devolve a margem e a data da leitura usadas', () => {
    expect(basis()).toEqual({ product: 'PAYROLL_LOAN', marginAvailableCents: 100_000, marginObservedAt: daysAgo(3), marginStale: false });
  });

  it('a parcela pode ser IGUAL à margem livre; um centavo acima bloqueia', () => {
    expect(basis({ installmentCents: 100_000 }).marginAvailableCents).toBe(100_000);
    const error = blocked({ installmentCents: 100_001 });
    expect(error).toMatchObject({ code: 'INSTALLMENT_ABOVE_MARGIN', status: 422, details: { installmentCents: 100_001, marginAvailableCents: 100_000 } });
  });

  it('margem lida há mais de 30 dias: simula, marcada como desatualizada', () => {
    expect(basis({ margins: [margin({ observedAt: daysAgo(30) })] }).marginStale).toBe(false);
    expect(basis({ margins: [margin({ observedAt: daysAgo(31) })] })).toMatchObject({ marginStale: true, marginObservedAt: daysAgo(31) });
    expect(basis({ margins: [margin({ observedAt: daysAgo(400) })] }).marginStale).toBe(true);
  });

  it('sem margem disponível não simula: produto sem leitura, zerada, negativa, bloqueada, não oferecida, não exibida', () => {
    expect(blocked({ margins: [] })).toMatchObject({ code: 'MARGIN_UNAVAILABLE', status: 422 });
    expect(blocked({ margins: [margin({ product: 'CREDIT_CARD' })] }).code).toBe('MARGIN_UNAVAILABLE');
    for (const [availability, availableCents] of [
      ['ZERO', 0],
      ['NEGATIVE', -5_000],
      ['BLOCKED', 100_000],
      ['NOT_OFFERED', null],
      ['ABSENT', null],
      // Estado "disponível" sem valor utilizável também não serve.
      ['AVAILABLE', null],
      ['AVAILABLE', 0],
    ] as const) {
      expect(blocked({ margins: [margin({ availability, availableCents })] })).toMatchObject({ code: 'MARGIN_UNAVAILABLE', details: { availability } });
    }
  });

  it('vínculo suprimido ou contato com óbito: não simula, mesmo com margem', () => {
    expect(blocked({ contact: { deceasedAt: daysAgo(1) } })).toMatchObject({ code: 'CONTACT_DECEASED', status: 409 });
    expect(blocked({ vinculo: { suppressedAt: daysAgo(1), suppressionReason: 'DO_NOT_CONTACT' } })).toMatchObject({ code: 'VINCULO_SUPPRESSED', status: 409 });
    expect(blocked({ vinculo: { suppressedAt: daysAgo(1), suppressionReason: 'DECEASED' } }).code).toBe('CONTACT_DECEASED');
  });

  it('só o empréstimo: produtos de cartão e margem eventual são recusados antes de qualquer outra regra', () => {
    for (const product of ['CREDIT_CARD', 'BENEFIT', 'BENEFIT_PURCHASE', 'BENEFIT_WITHDRAWAL', 'EVENTUAL', 'OUTRO']) {
      expect(blocked({ product, margins: [margin({ product })] })).toMatchObject({ code: 'PRODUCT_NOT_SUPPORTED', status: 422, details: { product } });
    }
    expect(blocked({ product: 'CREDIT_CARD', contact: { deceasedAt: daysAgo(1) } }).code).toBe('PRODUCT_NOT_SUPPORTED');
  });
});

describe('createCreditSimulation', () => {
  it('grava entradas, resultado, margem e leitura usadas, lead e autor — em centavos inteiros', async () => {
    const result = await createCreditSimulation(input());

    expect(result.status).toBe('created');
    expect(state.db.simulations).toHaveLength(1);
    expect(state.db.simulations[0]).toMatchObject({
      tenantId: 't1',
      contactId: 'c1',
      vinculoId: 'v1',
      leadId: 'lead-1',
      product: 'PAYROLL_LOAN',
      installmentCents: 35_000,
      termMonths: 84,
      monthlyRateBps: 180,
      releasedCents: 1_509_952,
      totalPaidCents: 2_940_000,
      totalInterestCents: 1_430_048,
      marginAvailableCents: 100_000,
      marginObservedAt: daysAgo(3),
      marginStale: false,
      rateTableId: null,
      rateTableName: null,
      bank: null,
      createdById: 'user-1',
      createdByName: 'Ana Atendente',
      createdAt: NOW,
    });
    if (result.status !== 'created') throw new Error('não criou');
    expect(serializeCreditSimulation(result.simulation)).toEqual({
      id: expect.any(String),
      contactId: 'c1',
      vinculoId: 'v1',
      leadId: 'lead-1',
      product: 'PAYROLL_LOAN',
      installmentCents: 35_000,
      termMonths: 84,
      monthlyRateBps: 180,
      releasedCents: 1_509_952,
      totalPaidCents: 2_940_000,
      totalInterestCents: 1_430_048,
      margin: { availableCents: 100_000, observedAt: daysAgo(3).toISOString(), stale: false, staleAfterDays: 30 },
      rateTable: null,
      bank: null,
      createdBy: { id: 'user-1', name: 'Ana Atendente' },
      createdAt: NOW.toISOString(),
    });
  });

  it('bloqueia NO SERVIDOR a parcela acima da margem livre do produto (nada é gravado nem emitido)', async () => {
    await expectBlocked(createCreditSimulation(input({ installmentCents: 100_001 })), 'INSTALLMENT_ABOVE_MARGIN', { marginAvailableCents: 100_000 }, 422);
    expect(state.db.simulations).toHaveLength(0);
    expect(state.db.feedbackEvents).toHaveLength(0);
    // No limite exato passa.
    expect((await createCreditSimulation(input({ installmentCents: 100_000 }))).status).toBe('created');
  });

  it('a margem é a do produto NAQUELE vínculo: a de outro vínculo do mesmo contato não vale', async () => {
    // v1b tem 900,00 livres; v1 tem 1.000,00.
    await expectBlocked(createCreditSimulation(input({ vinculoId: 'v1b', installmentCents: 95_000 })), 'INSTALLMENT_ABOVE_MARGIN', { marginAvailableCents: 90_000 });
    expect((await createCreditSimulation(input({ vinculoId: 'v1', installmentCents: 95_000 }))).status).toBe('created');
  });

  it('margem desatualizada: grava com marginStale e a data da leitura antiga', async () => {
    state.db.margins[0]!.observedAt = daysAgo(45);
    const result = await createCreditSimulation(input());
    expect(result.status).toBe('created');
    expect(state.db.simulations[0]).toMatchObject({ marginStale: true, marginObservedAt: daysAgo(45) });
  });

  it('sem margem, vínculo suprimido, óbito e produto de cartão: não simula', async () => {
    await expectBlocked(createCreditSimulation(input({ product: 'CREDIT_CARD', installmentCents: 10_000 })), 'PRODUCT_NOT_SUPPORTED', undefined, 422);

    state.db.margins[0]!.availability = 'ZERO';
    state.db.margins[0]!.availableCents = 0;
    await expectBlocked(createCreditSimulation(input()), 'MARGIN_UNAVAILABLE', { availability: 'ZERO' }, 422);
    state.db.margins[0]!.availability = 'AVAILABLE';
    state.db.margins[0]!.availableCents = 100_000;

    state.db.vinculos[0]!.suppressedAt = daysAgo(1);
    state.db.vinculos[0]!.suppressionReason = 'DO_NOT_CONTACT';
    await expectBlocked(createCreditSimulation(input()), 'VINCULO_SUPPRESSED', undefined, 409);
    // O outro vínculo do contato, sem marca, continua simulável.
    expect((await createCreditSimulation(input({ vinculoId: 'v1b' }))).status).toBe('created');

    state.db.contacts[0]!.deceasedAt = daysAgo(1);
    await expectBlocked(createCreditSimulation(input({ vinculoId: 'v1b' })), 'CONTACT_DECEASED', undefined, 409);
    expect(state.db.simulations).toHaveLength(1);
  });

  it('respeita o tenant e o contato: vínculo de outro tenant ou de outro contato não é encontrado', async () => {
    expect(await createCreditSimulation(input({ tenantId: 't2' }))).toEqual({ status: 'not_found', resource: 'Contact' });
    expect(await createCreditSimulation(input({ vinculoId: 'v2' }))).toEqual({ status: 'not_found', resource: 'ContactVinculo' });
    expect(await createCreditSimulation(input({ tenantId: 't2', contactId: 'c2', vinculoId: 'v1' }))).toEqual({ status: 'not_found', resource: 'ContactVinculo' });
    expect(state.db.simulations).toHaveLength(0);
  });

  it('com tabela de taxa: a taxa e o banco são os da tabela, e o nome fica copiado', async () => {
    const result = await createCreditSimulation(input({ rateTableId: 'rt1', monthlyRateBps: null, bank: 'Digitado e ignorado' }));
    expect(result.status).toBe('created');
    expect(state.db.simulations[0]).toMatchObject({ monthlyRateBps: 180, rateTableId: 'rt1', rateTableName: 'Tabela Normal', bank: 'Banco Exemplo', releasedCents: 1_509_952 });
  });

  it('tabela: prazo fora do intervalo, desativada, de outro tenant ou com a taxa alterada depois que o atendente viu', async () => {
    await expectBlocked(createCreditSimulation(input({ rateTableId: 'rt1', termMonths: 97 })), 'TERM_OUTSIDE_RATE_TABLE', { minTermMonths: 12, maxTermMonths: 96 }, 422);
    await expectBlocked(createCreditSimulation(input({ rateTableId: 'rt1', termMonths: 11 })), 'TERM_OUTSIDE_RATE_TABLE');
    await expectBlocked(createCreditSimulation(input({ rateTableId: 'rt-off' })), 'RATE_TABLE_INACTIVE', undefined, 422);
    await expectBlocked(createCreditSimulation(input({ rateTableId: 'rt-t2' })), 'RATE_TABLE_NOT_FOUND', undefined, 404);
    await expectBlocked(createCreditSimulation(input({ rateTableId: 'rt1', monthlyRateBps: 175 })), 'RATE_TABLE_CHANGED', { monthlyRateBps: 180 }, 409);
    expect(state.db.simulations).toHaveLength(0);
  });

  it('sem tabela: usa a taxa digitada e o banco informado; sem taxa nenhuma, recusa', async () => {
    await createCreditSimulation(input({ monthlyRateBps: 0, bank: '  Banco Digitado  ' }));
    expect(state.db.simulations[0]).toMatchObject({ monthlyRateBps: 0, releasedCents: 2_940_000, totalInterestCents: 0, bank: 'Banco Digitado', rateTableId: null });
    await expectBlocked(createCreditSimulation(input({ monthlyRateBps: null })), 'RATE_REQUIRED', undefined, 400);
  });

  it('contato sem lead: a simulação é gravada sem leadId', async () => {
    state.db.leads.length = 0;
    await createCreditSimulation(input());
    expect(state.db.simulations[0]!.leadId).toBeNull();
  });

  it('nova simulação = novo registro: a anterior fica intacta e não existe caminho de alteração', async () => {
    const first = await createCreditSimulation(input());
    const snapshot = structuredClone(state.db.simulations[0]);
    const second = await createCreditSimulation(input({ installmentCents: 40_000, termMonths: 96, now: new Date(NOW.getTime() + 60_000) }));

    expect(state.db.simulations).toHaveLength(2);
    expect(state.db.simulations[0]).toEqual(snapshot);
    if (first.status !== 'created' || second.status !== 'created') throw new Error('não criou');
    expect(second.simulation.id).not.toBe(first.simulation.id);
    const service = await import('../credit-simulations');
    expect(Object.keys(service).filter((name) => /^(update|edit|delete|remove|patch|set)/i.test(name))).toEqual([]);
  });
});

describe('simulation.created — retorno ao Margens', () => {
  it('emite o evento do contrato só com o vínculo simulado, na mesma transação', async () => {
    const result = await createCreditSimulation(input({ rateTableId: 'rt1' }));
    if (result.status !== 'created') throw new Error('não criou');

    expect(state.db.feedbackEvents).toHaveLength(1);
    expect(state.db.feedbackEvents[0]).toMatchObject({
      tenantId: 't1',
      provider: 'margens',
      type: 'simulation.created',
      contactId: 'c1',
      ref: `simulation:${result.simulation.id}`,
      occurredAt: NOW,
      seq: null,
      payload: {
        // O contato tem dois vínculos (vin_001 e vin_002): só o simulado vai no evento.
        vinculoIds: ['vin_001'],
        simulation: {
          simulationId: result.simulation.id,
          product: 'PAYROLL_LOAN',
          installmentCents: 35_000,
          termMonths: 84,
          monthlyRateBps: 180,
          releasedCents: 1_509_952,
          bank: 'Banco Exemplo',
        },
      },
    });

    // Como o Margens o recebe (GET /feedback): envelope do contrato, sem nada além do resumo.
    const page = await readFeedbackPage('t1', { after: null, limit: 10 });
    expect(page.events).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        type: 'simulation.created',
        version: 1,
        occurredAt: NOW.toISOString(),
        seq: '1',
        data: {
          vinculoIds: ['vin_001'],
          simulation: {
            simulationId: result.simulation.id,
            product: 'PAYROLL_LOAN',
            installmentCents: 35_000,
            termMonths: 84,
            monthlyRateBps: 180,
            releasedCents: 1_509_952,
            bank: 'Banco Exemplo',
          },
        },
      },
    ]);
  });

  it('sem banco o campo é omitido; o payload não leva nome, CPF, telefone, autor nem margem', async () => {
    await createCreditSimulation(input());
    const payload = state.db.feedbackEvents[0]!.payload as { simulation: Record<string, unknown> };
    expect(Object.keys(payload).sort()).toEqual(['simulation', 'vinculoIds']);
    expect(Object.keys(payload.simulation).sort()).toEqual(['installmentCents', 'monthlyRateBps', 'product', 'releasedCents', 'simulationId', 'termMonths']);
    expect(JSON.stringify(payload)).not.toMatch(/Pessoa|Ana|5562|margin|createdBy/);
  });

  it('cada simulação gera o seu evento, para o vínculo dela', async () => {
    await createCreditSimulation(input());
    await createCreditSimulation(input({ vinculoId: 'v1b', installmentCents: 20_000 }));
    expect(state.db.feedbackEvents.map((event) => (event.payload as { vinculoIds: string[] }).vinculoIds)).toEqual([['vin_001'], ['vin_002']]);
    expect(new Set(state.db.feedbackEvents.map((event) => event.ref)).size).toBe(2);
  });

  it('simulação recusada não emite nada', async () => {
    await expectBlocked(createCreditSimulation(input({ installmentCents: 100_001 })), 'INSTALLMENT_ABOVE_MARGIN');
    await expectBlocked(createCreditSimulation(input({ product: 'BENEFIT' })), 'PRODUCT_NOT_SUPPORTED');
    expect(state.db.feedbackEvents).toHaveLength(0);
  });

  it('vínculo que não veio do Margens: simula, mas não gera evento', async () => {
    state.db.vinculos[0]!.source = 'manual';
    const result = await createCreditSimulation(input());
    expect(result.status).toBe('created');
    expect(state.db.feedbackEvents).toHaveLength(0);
  });

  it('falha ao gravar na fila não desfaz a simulação: fica salva e a falha é registrada', async () => {
    state.prisma.failNext('integrationFeedbackEvent', 'createMany');
    const result = await createCreditSimulation(input());

    expect(result.status).toBe('created');
    expect(state.db.simulations).toHaveLength(1);
    expect(state.db.feedbackEvents).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'integrations.margens.feedback.emit_failed',
      expect.objectContaining({ tenantId: 't1', contactId: 'c1', types: ['simulation.created'], inTransaction: true })
    );
  });

  it('se a gravação da simulação falhar, nada fica na fila', async () => {
    state.prisma.failNext('creditSimulation', 'create');
    await expect(createCreditSimulation(input())).rejects.toThrow('falha simulada');
    expect(state.db.simulations).toHaveLength(0);
    expect(state.db.feedbackEvents).toHaveLength(0);
  });
});

describe('listCreditSimulations', () => {
  it('lista as do contato (ou de um vínculo) da mais nova para a mais antiga, só do próprio tenant', async () => {
    await createCreditSimulation(input({ now: new Date(NOW.getTime() + 1_000) }));
    await createCreditSimulation(input({ vinculoId: 'v1b', installmentCents: 20_000, now: new Date(NOW.getTime() + 2_000) }));
    await createCreditSimulation(input({ installmentCents: 50_000, now: new Date(NOW.getTime() + 3_000) }));
    await createCreditSimulation(input({ tenantId: 't2', contactId: 'c2', vinculoId: 'v2', now: NOW }));

    const all = await listCreditSimulations({ tenantId: 't1', contactId: 'c1' });
    expect(all?.map((item) => [item.vinculoId, item.installmentCents])).toEqual([
      ['v1', 50_000],
      ['v1b', 20_000],
      ['v1', 35_000],
    ]);
    const one = await listCreditSimulations({ tenantId: 't1', contactId: 'c1', vinculoId: 'v1b' });
    expect(one?.map((item) => item.installmentCents)).toEqual([20_000]);
    expect((await listCreditSimulations({ tenantId: 't1', contactId: 'c1', limit: 1 }))?.length).toBe(1);

    // Contato de outro tenant: não existe para quem pergunta.
    expect(await listCreditSimulations({ tenantId: 't1', contactId: 'c2' })).toBeNull();
    expect(await listCreditSimulations({ tenantId: 't2', contactId: 'c1' })).toBeNull();
    expect((await listCreditSimulations({ tenantId: 't2', contactId: 'c2' }))?.map((item) => item.vinculoId)).toEqual(['v2']);
  });
});

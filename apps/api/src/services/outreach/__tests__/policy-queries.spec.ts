import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, ENABLED_OUTREACH, type FakeDb } from './fake-prisma';

/**
 * Orçamento de consultas do motor de política (caminho quente de envio). Conta cada chamada ao Prisma em memória —
 * `modelo.método` e `$executeRaw`/`$queryRaw` (o `$transaction` só agrupa). Se um destes números mudar, foi
 * acrescentada (ou removida) uma ida ao banco por envio: ajuste de propósito, nunca por acidente.
 */

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as Record<string, unknown>, calls: [] as string[] }));

vi.mock('../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { evaluateSendPolicy, type SendPolicyInput } from '../policy';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = new Date('2026-11-24T14:00:00.000Z'); // terça, 11:00 em São Paulo
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const GOOD_TEXT = 'Olá, aqui é a Ana, da ACME Crédito. Se não quiser receber nossas mensagens, responda SAIR.';
const brokerOk = vi.fn(async () => ({ instance: { id: 'broker-1', status: 'connected', connected: true, restrictionActive: false } }));

/** Envolve o Prisma falso contando cada consulta. */
const countingPrisma = (db: FakeDb) => {
  const client = createFakePrisma(db);
  const counted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(client)) {
    if (name === '$transaction') continue;
    if (typeof value === 'function') {
      counted[name] = (...args: unknown[]) => {
        state.calls.push(name);
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    } else if (value && typeof value === 'object') {
      counted[name] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([method, fn]) => [
          method,
          (...args: unknown[]) => {
            state.calls.push(`${name}.${method}`);
            return (fn as (...a: unknown[]) => unknown)(...args);
          },
        ])
      );
    }
  }
  counted.$transaction = async (fn: (tx: unknown) => unknown) => fn(counted);
  return counted;
};

const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', settings: { outreach: ENABLED_OUTREACH } });
  db.contacts.push({
    id: 'c1',
    tenantId: 't1',
    isBlocked: false,
    primaryPhone: '+5511988887777',
    timezone: null,
    isInssBeneficiary: false,
    inssBenefitGrantedAt: null,
  });
  db.instances.push({
    id: 'i1',
    tenantId: 't1',
    brokerId: 'broker-1',
    phoneNumber: null,
    metadata: { outreach: { firstConnectedAt: ago(60 * DAY).toISOString(), stateUpdatedAt: NOW.toISOString(), stateSource: 'webhook' } },
  });
  db.consents.push({
    id: 'consent-1',
    tenantId: 't1',
    contactId: 'c1',
    legalBasis: 'CONSENT',
    sourceType: 'DIRECT',
    source: 'formulário do site',
    collectedAt: ago(10 * DAY),
    consentText: 'Aceito receber contato da ACME pelo WhatsApp.',
    revokedAt: null,
    createdAt: ago(10 * DAY),
  });
  state.db = db;
  state.prisma = countingPrisma(db);
  return db;
};

const addInbound = (db: FakeDb, createdAt: Date, extra: Record<string, unknown> = {}) =>
  db.messages.push({
    id: `in-${db.messages.length + 1}`,
    tenantId: 't1',
    ticketId: 'ticket-1',
    contactId: 'c1',
    instanceId: 'i1',
    direction: 'INBOUND',
    externalId: `wamid-${db.messages.length + 1}`,
    status: 'SENT',
    createdAt,
    ...extra,
  });

const evaluate = async (overrides: Partial<SendPolicyInput> = {}) => {
  state.calls = [];
  const decision = await evaluateSendPolicy(
    {
      tenantId: 't1',
      ticketId: 'ticket-1',
      contactId: 'c1',
      instanceId: 'i1',
      content: { text: GOOD_TEXT, hasMedia: false },
      now: new Date(),
      ...overrides,
    },
    { brokerFetcher: brokerOk }
  );
  return { decision, calls: [...state.calls] };
};

/** Contato como send-message.ts já leu (linha inteira) logo antes do despacho. */
const prefetchedContact = () => ({ ...(state.db.contacts[0] as Record<string, unknown>) }) as never;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('consultas por envio (motor de política)', () => {
  it('resposta na janela de 24 h: 4 consultas na pré-checagem e 3 no despacho (contato já lido pelo envio)', async () => {
    const db = seed();
    addInbound(db, ago(HOUR));

    const precheck = await evaluate({ phase: 'precheck' });
    expect(precheck.decision.kind).toBe('REPLY');
    expect(precheck.calls.sort()).toEqual(
      ['contact.findFirst', 'message.findFirst', 'suppressionEntry.findMany', 'whatsAppInstance.findFirst'].sort()
    );

    const dispatch = await evaluate({ phase: 'dispatch', contact: prefetchedContact() });
    expect(dispatch.decision.kind).toBe('REPLY');
    expect(dispatch.calls.sort()).toEqual(['message.findFirst', 'suppressionEntry.findMany', 'whatsAppInstance.findFirst'].sort());
  });

  it('primeiro contato: 14 consultas na pré-checagem e 18 no despacho (com a reserva sob lock)', async () => {
    seed();
    const precheck = await evaluate({ phase: 'precheck' });
    expect(precheck.decision.kind).toBe('FIRST_CONTACT');
    expect(precheck.calls).toHaveLength(14);
    // Nenhuma leitura repetida de tenant, instância, contato ou consentimento dentro da mesma avaliação. Os
    // consentimentos ativos vêm numa leitura só (o aceite é escolhido pelo telefone principal, em memória), e o
    // vencimento do contato vindo do Margens custa UMA leitura de vínculos quando não há nada vencido.
    for (const single of [
      'tenant.findUnique',
      'whatsAppInstance.findFirst',
      'contact.findFirst',
      'contactConsent.findMany',
      'contactVinculo.findMany',
      'suppressionEntry.findMany',
    ]) {
      expect(precheck.calls.filter((call) => call === single)).toHaveLength(1);
    }
    expect(precheck.calls.filter((call) => call === 'contactConsent.findFirst')).toHaveLength(0);
    // Contagem do dia, última vez e taxa de resposta saem de UMA leitura de FIRST_CONTACT_SENT (índice
    // tenant/instância/tipo/data), não de count + findFirst + findMany. O único count é o do teto do TENANT (soma de
    // todos os números, índice tenant/tipo/data).
    expect(precheck.calls.filter((call) => call === 'outreachEvent.count')).toHaveLength(1);

    const dispatch = await evaluate({ phase: 'dispatch', contact: prefetchedContact() });
    expect(dispatch.decision).toMatchObject({ kind: 'FIRST_CONTACT', reserved: true });
    // +1 do teto do tenant fora do lock e +1 do lock por tenant na reserva; sob o lock, a leitura de eventos e a das
    // instâncias que já existiam passaram a servir também ao teto do tenant (não há leitura a mais).
    expect(dispatch.calls).toHaveLength(18);
    expect(dispatch.calls.filter((call) => call === 'contactVinculo.findMany')).toHaveLength(1);
    expect(dispatch.calls.filter((call) => call === '$queryRaw')).toHaveLength(2);
    expect(dispatch.calls.filter((call) => call === 'contact.findFirst')).toHaveLength(0);
  });

  it('estado velho relido no broker: a instância é lida uma vez sob o lock (estado + número da coluna juntos)', async () => {
    const db = seed();
    (db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach.stateUpdatedAt = ago(HOUR).toISOString();
    const precheck = await evaluate({ phase: 'precheck' });
    expect(precheck.decision.kind).toBe('FIRST_CONTACT');
    expect(brokerOk).toHaveBeenCalled();
    // 1 leitura da política + 1 sob o lock de applyInstanceStateSignal (antes: + 1 só para o phoneNumber).
    expect(precheck.calls.filter((call) => call === 'whatsAppInstance.findFirst')).toHaveLength(2);
  });

  it('reengajamento: 9 consultas por fase (sem orçamento, saúde nem broker)', async () => {
    const db = seed();
    addInbound(db, ago(30 * DAY), { ticketId: 'old-ticket' });
    const precheck = await evaluate({ phase: 'precheck' });
    expect(precheck.decision.kind).toBe('REENGAGEMENT');
    // 8 de antes + 1 do vencimento do contato vindo do Margens (toda mensagem iniciada pela empresa confere).
    expect(precheck.calls).toHaveLength(9);
    expect(precheck.calls.filter((call) => call === 'contactVinculo.findMany')).toHaveLength(1);
  });
});

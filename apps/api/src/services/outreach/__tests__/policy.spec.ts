import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, ENABLED_OUTREACH, type FakeDb } from './fake-prisma';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as Record<string, unknown> }));

vi.mock('../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { evaluateSendPolicy, recordOutreachSendFailure, recordOutreachSendOutcome } from '../policy';
import { OutreachPolicyError } from '../errors';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = new Date('2026-11-24T14:00:00.000Z'); // terça, 11:00 em São Paulo
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const freshState = () => ({ firstConnectedAt: ago(60 * DAY).toISOString(), stateUpdatedAt: NOW.toISOString(), stateSource: 'webhook' });
const brokerOk = vi.fn(async () => ({ instance: { id: 'broker-1', status: 'connected', connected: true, restrictionActive: false } }));
const brokerDown = vi.fn(async () => {
  throw new Error('ECONNREFUSED');
});

const seed = ({
  outreach = ENABLED_OUTREACH as Record<string, unknown> | null,
  contact = {},
  instanceOutreach = freshState() as Record<string, unknown>,
  consent = true,
}: {
  outreach?: Record<string, unknown> | null;
  contact?: Record<string, unknown>;
  instanceOutreach?: Record<string, unknown>;
  consent?: boolean | Record<string, unknown>;
} = {}) => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', settings: outreach ? { outreach } : {} });
  db.contacts.push({
    id: 'c1',
    tenantId: 't1',
    isBlocked: false,
    primaryPhone: '+5511988887777',
    timezone: null,
    isInssBeneficiary: false,
    inssBenefitGrantedAt: null,
    ...contact,
  });
  db.instances.push({ id: 'i1', tenantId: 't1', brokerId: 'broker-1', metadata: { outreach: instanceOutreach } });
  if (consent) {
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
      ...(typeof consent === 'object' ? consent : {}),
    });
  }
  state.db = db;
  state.prisma = createFakePrisma(db);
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

const addEvent = (db: FakeDb, type: string, createdAt: Date, extra: Record<string, unknown> = {}) =>
  db.events.push({ id: `ev-${db.events.length + 1}`, tenantId: 't1', instanceId: 'i1', contactId: 'c1', type, details: {}, createdAt, ...extra });

const GOOD_TEXT = 'Olá, aqui é a Ana, da ACME Crédito. Se não quiser receber nossas mensagens, responda SAIR.';

const evaluate = (overrides: Partial<Parameters<typeof evaluateSendPolicy>[0]> = {}, fetcher = brokerOk) =>
  evaluateSendPolicy(
    {
      tenantId: 't1',
      ticketId: 'ticket-1',
      contactId: 'c1',
      instanceId: 'i1',
      content: { text: GOOD_TEXT, hasMedia: false },
      now: new Date(),
      ...overrides,
    },
    { brokerFetcher: fetcher }
  );

const expectBlocked = async (promise: Promise<unknown>, code: string, details?: Record<string, unknown>) => {
  const error = await promise.then(
    () => null,
    (err: unknown) => err
  );
  expect(error).toBeInstanceOf(OutreachPolicyError);
  expect(error).toMatchObject({ code, ...(details ? { details: expect.objectContaining(details) } : {}) });
  return error as OutreachPolicyError;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  brokerOk.mockClear();
  brokerDown.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('outreach desligado (padrão = comportamento anterior)', () => {
  it('bloqueia mensagem iniciada pela empresa com OUTREACH_DISABLED (409, mesma mensagem da janela de 24 h)', async () => {
    const db = seed({ outreach: null });
    const error = await expectBlocked(evaluate(), 'OUTREACH_DISABLED');
    expect(error.status).toBe(409);
    expect(error.message).toBe('A janela de atendimento do WhatsApp está fechada.');
    expect(db.events).toEqual([expect.objectContaining({ type: 'BLOCKED', code: 'OUTREACH_DISABLED' })]);
    expect(brokerOk).not.toHaveBeenCalled();
  });

  it('libera resposta a INBOUND do mesmo ticket + instância nas últimas 24 h', async () => {
    const db = seed({ outreach: null });
    addInbound(db, ago(2 * HOUR));
    await expect(evaluate()).resolves.toMatchObject({ kind: 'REPLY', reserved: false });
    expect(db.events).toEqual([]);
  });

  it('INBOUND de outro ticket ou com mais de 24 h não abre a janela', async () => {
    const db = seed({ outreach: null });
    addInbound(db, ago(25 * HOUR));
    addInbound(db, ago(HOUR), { ticketId: 'other-ticket' });
    await expectBlocked(evaluate(), 'OUTREACH_DISABLED');
  });

  it('mantém a exigência de instância', async () => {
    seed({ outreach: null });
    await expect(evaluate({ instanceId: null })).rejects.toThrow('Selecione uma instância WhatsApp para enviar.');
  });
});

describe('respostas (janela de 24 h)', () => {
  it('bloqueio total do número vale também para respostas (NUMBER_RESTRICTED 423)', async () => {
    const db = seed({ outreach: null, instanceOutreach: { ...freshState(), hardStop: { reason: 'LOCKED', until: null } } });
    addInbound(db, ago(HOUR));
    const error = await expectBlocked(evaluate(), 'NUMBER_RESTRICTED', { reason: 'LOCKED', hardStop: true });
    expect(error.status).toBe(423);
  });

  it('opt-out posterior à mensagem recebida bloqueia; mensagem recebida depois do opt-out libera respostas', async () => {
    const db = seed();
    addInbound(db, ago(2 * HOUR));
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hashOf('+5511988887777'), reason: 'OPT_OUT', createdAt: ago(HOUR), expiresAt: null });
    await expectBlocked(evaluate(), 'CONTACT_OPTED_OUT');
    // A confirmação do próprio opt-out passa (purpose só é definido pelo servidor).
    await expect(evaluate({ purpose: 'OPT_OUT_CONFIRMATION' })).resolves.toMatchObject({ kind: 'REPLY' });
    addInbound(db, ago(10 * 60 * 1000));
    await expect(evaluate()).resolves.toMatchObject({ kind: 'REPLY' });
  });

  it('contato bloqueado não recebe nem resposta; outras listas não bloqueiam respostas', async () => {
    const db = seed({ contact: { isBlocked: true } });
    addInbound(db, ago(HOUR));
    await expectBlocked(evaluate(), 'CONTACT_SUPPRESSED', { reason: 'CONTACT_BLOCKED' });
    db.contacts[0]!.isBlocked = false;
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hashOf('+5511988887777'), reason: 'NAO_ME_PERTURBE', createdAt: ago(DAY), expiresAt: null });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'REPLY' });
  });

  it('respostas não consultam o broker nem o orçamento', async () => {
    const db = seed({ instanceOutreach: {} });
    addInbound(db, ago(HOUR));
    await expect(evaluate({}, brokerDown)).resolves.toMatchObject({ kind: 'REPLY' });
    expect(brokerDown).not.toHaveBeenCalled();
  });
});

import { fingerprintPhone } from '../phone-hash';
const hashOf = (phone: string) => fingerprintPhone(phone)!.hash;

describe('primeiro contato: checagens 2–12 na ordem', () => {
  it('libera um primeiro contato completo e classifica corretamente', async () => {
    seed();
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT', reserved: false });
  });

  it('2: supressão (OPT_OUT → CONTACT_OPTED_OUT; outras → CONTACT_SUPPRESSED) e contato bloqueado', async () => {
    const db = seed();
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hashOf('11988887777'), reason: 'STATE_LIST', createdAt: ago(DAY), expiresAt: null });
    await expectBlocked(evaluate(), 'CONTACT_SUPPRESSED', { reason: 'STATE_LIST' });
    db.suppressions.push({ id: 's2', tenantId: 't1', phoneHash: hashOf('11988887777'), reason: 'OPT_OUT', createdAt: ago(DAY), expiresAt: null });
    await expectBlocked(evaluate(), 'CONTACT_OPTED_OUT');
    db.suppressions.splice(0);
    db.suppressions.push({ id: 's3', tenantId: 't1', phoneHash: hashOf('11988887777'), reason: 'MANUAL', createdAt: ago(DAY), expiresAt: ago(HOUR) });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
    db.contacts[0]!.isBlocked = true;
    await expectBlocked(evaluate(), 'CONTACT_SUPPRESSED', { reason: 'CONTACT_BLOCKED' });
  });

  it('3: exige consentimento ativo com base CONSENT, origem, data e texto (422)', async () => {
    seed({ consent: false });
    const error = await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
    expect(error.status).toBe(422);
    seed({ consent: { legalBasis: 'LEGITIMATE_INTEREST' } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
    seed({ consent: { revokedAt: ago(HOUR) } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
    seed({ consent: { consentText: '   ' } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
  });

  it('4: INSS exige DDB, 180 dias desde a DDB e consentimento DIRECT', async () => {
    seed({ contact: { isInssBeneficiary: true } });
    await expectBlocked(evaluate(), 'INSS_CONTACT_RESTRICTED', { reason: 'MISSING_BENEFIT_GRANT_DATE' });
    seed({ contact: { isInssBeneficiary: true, inssBenefitGrantedAt: ago(179 * DAY) } });
    const error = await expectBlocked(evaluate(), 'INSS_CONTACT_RESTRICTED', { reason: 'WITHIN_180_DAYS_OF_GRANT' });
    expect(error.details.allowedFrom).toBe(new Date(ago(179 * DAY).getTime() + 180 * DAY).toISOString());
    seed({ contact: { isInssBeneficiary: true, inssBenefitGrantedAt: ago(181 * DAY) }, consent: { sourceType: 'PARTNER' } });
    await expectBlocked(evaluate(), 'INSS_CONTACT_RESTRICTED', { reason: 'CONSENT_NOT_DIRECT' });
    seed({ contact: { isInssBeneficiary: true, inssBenefitGrantedAt: ago(181 * DAY) } });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
  });

  it('5: fora do horário devolve nextWindowAt (fuso do contato tem prioridade)', async () => {
    seed();
    vi.setSystemTime(new Date('2026-11-22T14:00:00.000Z')); // domingo
    await expectBlocked(evaluate(), 'OUTSIDE_CONTACT_HOURS', { nextWindowAt: '2026-11-23T12:00:00.000Z', closedReason: 'SUNDAY' });
    vi.setSystemTime(new Date('2026-11-24T12:30:00.000Z')); // 09:30 SP = 08:30 Manaus
    seed({ contact: { timezone: 'America/Manaus' } });
    await expectBlocked(evaluate(), 'OUTSIDE_CONTACT_HOURS', { nextWindowAt: '2026-11-24T13:00:00.000Z' });
  });

  it('6: lembrete só 72 h depois (429) e pausa de 90 dias após 2 sem resposta (409)', async () => {
    const db = seed();
    addEvent(db, 'FIRST_CONTACT_SENT', ago(10 * HOUR), { instanceId: 'other-instance' });
    const tooSoon = await expectBlocked(evaluate(), 'CONTACT_FOLLOW_UP_TOO_SOON', {
      retryAt: new Date(NOW.getTime() + 62 * HOUR).toISOString(),
      unanswered: 1,
      followUpHours: 72,
    });
    expect(tooSoon.status).toBe(429);
    addEvent(db, 'REENGAGEMENT_SENT', ago(9 * HOUR));
    const cooldown = await expectBlocked(evaluate(), 'CONTACT_COOLDOWN');
    expect(cooldown.status).toBe(409);
    // Uma resposta do contato zera a contagem.
    addInbound(db, ago(HOUR), { ticketId: 'old-ticket' });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'REENGAGEMENT' });
  });

  it('6: o lembrete devolve o intervalo efetivo do tenant (followUpHours configurado)', async () => {
    const db = seed({ outreach: { ...ENABLED_OUTREACH, limits: { followUpHours: 96 } } });
    addEvent(db, 'FIRST_CONTACT_SENT', ago(10 * HOUR));
    await expectBlocked(evaluate(), 'CONTACT_FOLLOW_UP_TOO_SOON', {
      retryAt: new Date(NOW.getTime() + 86 * HOUR).toISOString(),
      followUpHours: 96,
    });
  });

  it('7–8: bloqueio total e pausas (463, timelock, cota, evento que sobrevive a metadata sobrescrito)', async () => {
    seed({ instanceOutreach: { ...freshState(), hardStop: { reason: 'TEMPORARILY_BANNED', until: new Date(NOW.getTime() + DAY).toISOString() } } });
    await expectBlocked(evaluate(), 'NUMBER_RESTRICTED', { reason: 'TEMPORARILY_BANNED' });
    seed({ instanceOutreach: { ...freshState(), pausedUntil: new Date(NOW.getTime() + 5 * HOUR).toISOString(), pauseReason: 'REACHOUT_RESTRICTED_463' } });
    await expectBlocked(evaluate(), 'NUMBER_RESTRICTED', { reason: 'REACHOUT_RESTRICTED_463' });
    seed({ instanceOutreach: { ...freshState(), capStatus: 'SECOND_WARNING', cycleEndsAt: new Date(NOW.getTime() + 2 * DAY).toISOString() } });
    await expectBlocked(evaluate(), 'NUMBER_RESTRICTED', { reason: 'NEW_CHAT_CAP_SECOND_WARNING' });
    const db = seed();
    addEvent(db, 'RESTRICTION_DETECTED', ago(HOUR), { contactId: null, code: '463', details: { pausedUntil: new Date(NOW.getTime() + 23 * HOUR).toISOString() } });
    await expectBlocked(evaluate(), 'NUMBER_RESTRICTED', { reason: 'REACHOUT_RESTRICTED_463' });
  });

  it('8: fail-closed — sem estado guardado e broker fora → NUMBER_RESTRICTED BROKER_STATE_UNKNOWN', async () => {
    seed({ instanceOutreach: { firstConnectedAt: ago(60 * DAY).toISOString() } });
    await expectBlocked(evaluate({}, brokerDown), 'NUMBER_RESTRICTED', { reason: 'BROKER_STATE_UNKNOWN', until: null });
    // Estado guardado (mesmo antigo) + broker fora: usa o guardado.
    seed({ instanceOutreach: { ...freshState(), stateUpdatedAt: ago(3 * DAY).toISOString() } });
    await expect(evaluate({}, brokerDown)).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
    expect(brokerDown).toHaveBeenCalledWith('broker-1', expect.any(Number));
  });

  it('8: relê o broker (estado velho) e grava a restrição informada', async () => {
    const db = seed({ instanceOutreach: { ...freshState(), stateUpdatedAt: ago(DAY).toISOString() } });
    const restricted = vi.fn(async () => ({
      instance: { restrictionActive: true, restrictionEndsAt: new Date(NOW.getTime() + 3 * HOUR).toISOString(), connected: true, status: 'connected' },
    }));
    await expectBlocked(evaluate({}, restricted), 'NUMBER_RESTRICTED', {
      reason: 'REACHOUT_TIMELOCK',
      until: new Date(NOW.getTime() + 27 * HOUR).toISOString(),
    });
    const outreach = (db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach;
    expect(outreach).toMatchObject({ restriction: { active: true }, stateSource: 'broker_refresh' });
    expect(db.events.map((event) => `${event.type}:${event.code}`)).toEqual(
      expect.arrayContaining(['RESTRICTION_DETECTED:REACHOUT_TIMELOCK', 'BLOCKED:NUMBER_RESTRICTED'])
    );
  });

  it('8: saúde — taxa de resposta < 5% com amostra ≥ 20 pausa 7 dias e grava CAP_WARNING', async () => {
    const db = seed();
    for (let index = 0; index < 25; index += 1) {
      addEvent(db, 'FIRST_CONTACT_SENT', ago((index + 2) * HOUR + 3 * DAY), { contactId: `other-${index}` });
    }
    await expectBlocked(evaluate(), 'NUMBER_RESTRICTED', { reason: 'LOW_REPLY_RATE', until: new Date(NOW.getTime() + 7 * DAY).toISOString() });
    expect(db.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'CAP_WARNING', code: 'HEALTH_LOW_REPLY_RATE' })]));
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach.pauseReason).toBe('LOW_REPLY_RATE');
  });

  it('9: número com menos de 72 h desde a primeira conexão', async () => {
    seed({ instanceOutreach: { ...freshState(), firstConnectedAt: ago(71 * HOUR).toISOString() } });
    await expectBlocked(evaluate(), 'NUMBER_TOO_NEW', { until: new Date(NOW.getTime() + HOUR).toISOString() });
    // Sem data conhecida nem mensagens: começa a contar agora (conservador) e grava.
    const db = seed({ instanceOutreach: { stateUpdatedAt: NOW.toISOString() } });
    await expectBlocked(evaluate(), 'NUMBER_TOO_NEW', { until: new Date(NOW.getTime() + 72 * HOUR).toISOString() });
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach.firstConnectedAt).toBe(NOW.toISOString());
  });

  it('9: data do broker substitui a guardada ao reler o estado (reset de credenciais = número novo)', async () => {
    const db = seed({ instanceOutreach: { ...freshState(), stateUpdatedAt: ago(DAY).toISOString() } });
    const relinked = vi.fn(async () => ({
      instance: { status: 'connected', connected: true, restrictionActive: false, firstConnectedAt: ago(2 * HOUR).toISOString() },
    }));
    await expectBlocked(evaluate({}, relinked), 'NUMBER_TOO_NEW', {
      until: new Date(NOW.getTime() + 70 * HOUR).toISOString(),
      firstConnectedAt: ago(2 * HOUR).toISOString(),
    });
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach.firstConnectedAt).toBe(ago(2 * HOUR).toISOString());
  });

  it('9: depois de um reset, mensagens do número anterior não provam a idade do número atual', async () => {
    const db = seed({ instanceOutreach: { stateUpdatedAt: NOW.toISOString(), firstConnectedAt: null, numberSince: ago(HOUR).toISOString() } });
    db.messages.push({ id: 'old-out', tenantId: 't1', ticketId: 'x', contactId: 'someone', instanceId: 'i1', direction: 'OUTBOUND', createdAt: ago(40 * DAY) });
    await expectBlocked(evaluate(), 'NUMBER_TOO_NEW', { until: new Date(NOW.getTime() + 72 * HOUR).toISOString() });
    // Sem reset registrado, a mensagem mais antiga da instância serve de estimativa.
    const db2 = seed({ instanceOutreach: { stateUpdatedAt: NOW.toISOString(), firstConnectedAt: null } });
    db2.messages.push({ id: 'old-out', tenantId: 't1', ticketId: 'x', contactId: 'someone', instanceId: 'i1', direction: 'OUTBOUND', createdAt: ago(40 * DAY) });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
  });

  it('troca de chip (coluna phoneNumber ≠ estado): recomeça a contagem e o histórico do número anterior não vale', async () => {
    const db = seed({ instanceOutreach: { ...freshState(), phoneNumber: '5511900001111' } });
    db.instances[0]!.phoneNumber = '+55 21 97777-6666';
    addInbound(db, ago(30 * DAY), { ticketId: 'old-ticket' });
    // Sem a troca seria reengajamento; com ela é primeiro contato de um número novo.
    const error = await expectBlocked(evaluate(), 'NUMBER_TOO_NEW', { until: new Date(NOW.getTime() + 72 * HOUR).toISOString() });
    expect(error.details).toMatchObject({ firstConnectedAt: NOW.toISOString() });
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach).toMatchObject({
      phoneNumber: '5521977776666',
      numberSince: NOW.toISOString(),
      firstConnectedAt: NOW.toISOString(),
    });
    expect(db.events).toEqual([expect.objectContaining({ type: 'BLOCKED', code: 'NUMBER_TOO_NEW', details: expect.objectContaining({ kind: 'FIRST_CONTACT' }) })]);
    // Mensagem recebida pelo número atual volta a valer para o reengajamento.
    vi.setSystemTime(new Date(NOW.getTime() + 2 * HOUR));
    addInbound(db, new Date(NOW.getTime() + HOUR), { ticketId: 'old-ticket' });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'REENGAGEMENT' });
  });

  it('10: orçamento diário (rampa da 1ª semana = 20) com limit/used/resetAt', async () => {
    const db = seed({ instanceOutreach: { ...freshState(), firstConnectedAt: ago(5 * DAY).toISOString() } });
    for (let index = 0; index < 20; index += 1) {
      addEvent(db, 'FIRST_CONTACT_SENT', ago(2 * HOUR - index * 60_000), { contactId: `other-${index}` });
      addInbound(db, ago(HOUR), { contactId: `other-${index}`, ticketId: `t-${index}` });
    }
    const error = await expectBlocked(evaluate(), 'OUTREACH_DAILY_CAP_REACHED', {
      limit: 20,
      used: 20,
      resetAt: '2026-11-25T03:00:00.000Z',
    });
    expect(error.status).toBe(429);
  });

  it('11: ritmo de 90 s entre primeiros contatos do número', async () => {
    const db = seed();
    addEvent(db, 'FIRST_CONTACT_SENT', ago(30_000), { contactId: 'someone-else' });
    await expectBlocked(evaluate(), 'OUTREACH_PACING', { retryAt: new Date(NOW.getTime() + 60_000).toISOString() });
  });

  it('12: conteúdo da primeira mensagem (422 com details.missing)', async () => {
    seed();
    const error = await expectBlocked(evaluate({ content: { text: 'Oi! Veja www.oferta.com', hasMedia: true } }), 'FIRST_MESSAGE_NONCOMPLIANT');
    expect(error.status).toBe(422);
    expect(error.details.missing).toEqual(['COMPANY_NAME', 'SAIR_INSTRUCTION', 'NO_URL', 'NO_MEDIA']);
  });

  it('a primeira falha vence: desligado antes de supressão/consentimento/horário', async () => {
    const db = seed({ outreach: { enabled: false }, consent: false, contact: { isBlocked: true } });
    vi.setSystemTime(new Date('2026-11-22T14:00:00.000Z'));
    await expectBlocked(evaluate(), 'OUTREACH_DISABLED');
    expect(db.events.filter((event) => event.type === 'BLOCKED')).toHaveLength(1);
  });
});

describe('reengajamento (escreveu nesta instância nos últimos 90 dias)', () => {
  it('pula consentimento, INSS, pausas, número novo, orçamento, ritmo e conteúdo', async () => {
    const db = seed({
      consent: false,
      contact: { isInssBeneficiary: true },
      instanceOutreach: { firstConnectedAt: ago(HOUR).toISOString(), stateUpdatedAt: NOW.toISOString(), capStatus: 'CAPPED' },
    });
    addInbound(db, ago(30 * DAY), { ticketId: 'old-ticket' });
    addEvent(db, 'FIRST_CONTACT_SENT', ago(10_000), { contactId: 'someone-else' });
    await expect(evaluate({ content: { text: 'link www.x.com', hasMedia: true } }, brokerDown)).resolves.toMatchObject({
      kind: 'REENGAGEMENT',
    });
    expect(brokerDown).not.toHaveBeenCalled();
  });

  it('mantém horário, frequência e bloqueio total', async () => {
    const db = seed();
    addInbound(db, ago(30 * DAY), { ticketId: 'old-ticket' });
    vi.setSystemTime(new Date('2026-11-24T22:00:00.000Z'));
    await expectBlocked(evaluate(), 'OUTSIDE_CONTACT_HOURS');
    vi.setSystemTime(NOW);
    addEvent(db, 'REENGAGEMENT_SENT', ago(DAY));
    await expectBlocked(evaluate(), 'CONTACT_FOLLOW_UP_TOO_SOON');
  });

  it('contato que escreveu há mais de 90 dias volta a ser primeiro contato', async () => {
    const db = seed({ consent: false });
    addInbound(db, ago(91 * DAY), { ticketId: 'old-ticket' });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
  });
});

describe('reserva atômica na fase de despacho', () => {
  it('o primeiro despacho reserva a vez; o seguinte (mesmo número) cai no ritmo', async () => {
    const db = seed();
    db.contacts.push({ ...db.contacts[0]!, id: 'c2', primaryPhone: '+5511977776666' });
    db.consents.push({ ...db.consents[0]!, id: 'consent-2', contactId: 'c2' });
    const first = await evaluate({ phase: 'dispatch' });
    expect(first).toMatchObject({ kind: 'FIRST_CONTACT', reserved: true });
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach.lastFirstContactAt).toBe(NOW.toISOString());
    await expectBlocked(evaluate({ phase: 'dispatch', contactId: 'c2' }), 'OUTREACH_PACING');
    vi.setSystemTime(new Date(NOW.getTime() + 91_000));
    await expect(evaluate({ phase: 'dispatch', contactId: 'c2' })).resolves.toMatchObject({ reserved: true });
  });

  it('despachos concorrentes do mesmo número: só um passa', async () => {
    const db = seed();
    db.contacts.push({ ...db.contacts[0]!, id: 'c2', primaryPhone: '+5511977776666' });
    db.consents.push({ ...db.consents[0]!, id: 'consent-2', contactId: 'c2' });
    // Serializa o $transaction como o advisory lock faria.
    let chain: Promise<unknown> = Promise.resolve();
    (state.prisma as Record<string, unknown>).$transaction = (fn: (tx: unknown) => Promise<unknown>) => {
      const run = chain.then(() => fn(state.prisma));
      chain = run.catch(() => undefined);
      return run;
    };
    const results = await Promise.allSettled([evaluate({ phase: 'dispatch' }), evaluate({ phase: 'dispatch', contactId: 'c2' })]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'OUTREACH_PACING' });
  });
});

describe('depois do transporte', () => {
  it('registra FIRST_CONTACT_SENT / REENGAGEMENT_SENT e ignora respostas', async () => {
    const db = seed();
    await recordOutreachSendOutcome({
      decision: { kind: 'FIRST_CONTACT', tenantId: 't1', contactId: 'c1', instanceId: 'i1', phone: '+5511988887777', reserved: true },
      messageId: 'm1',
    });
    await recordOutreachSendOutcome({
      decision: { kind: 'REENGAGEMENT', tenantId: 't1', contactId: 'c1', instanceId: 'i1', phone: null, reserved: false },
      messageId: 'm2',
      uncertain: true,
    });
    await recordOutreachSendOutcome({
      decision: { kind: 'REPLY', tenantId: 't1', contactId: 'c1', instanceId: 'i1', phone: null, reserved: false },
      messageId: 'm3',
    });
    expect(db.events).toEqual([
      expect.objectContaining({ type: 'FIRST_CONTACT_SENT', messageId: 'm1', details: {} }),
      expect.objectContaining({ type: 'REENGAGEMENT_SENT', messageId: 'm2', details: { uncertain: true } }),
    ]);
  });

  it('INVALID_TO num primeiro contato inclui o número como INVALID_NUMBER', async () => {
    const db = seed();
    const decision = { kind: 'FIRST_CONTACT' as const, tenantId: 't1', contactId: 'c1', instanceId: 'i1', phone: '+5511988887777', reserved: true };
    await recordOutreachSendFailure({ decision, errorCode: 'RATE_LIMITED' });
    expect(db.suppressions).toHaveLength(0);
    await recordOutreachSendFailure({ decision, errorCode: 'INVALID_TO' });
    expect(db.suppressions).toEqual([expect.objectContaining({ reason: 'INVALID_NUMBER', phoneHash: hashOf('+5511988887777'), phoneLast4: '7777' })]);
    await recordOutreachSendFailure({ decision: { ...decision, kind: 'REENGAGEMENT' }, errorCode: 'INVALID_TO' });
    expect(db.suppressions).toHaveLength(1);
  });
});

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
import { MARGENS_LEGITIMATE_INTEREST_VERSION, revokeActiveConsents, revokeConsentsForPhone } from '../consent';

const LEGAL_OPINION = 'Parecer jurídico 2026/11 — abordagem de leads do Margens';
const LEGITIMATE_INTEREST_ON = {
  ...ENABLED_OUTREACH,
  legalBasis: { legitimateInterest: { enabled: true, reference: LEGAL_OPINION, enabledAt: '2026-11-20T12:00:00.000Z', enabledById: 'admin-1' } },
};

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
const KITVOX_AUTHORIZATION = { credentialId: 'credential-1', eventKey: 'wa-hook:test', phone: '5511988887777' };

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
    const error = await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS', { legitimateInterestEnabled: false });
    expect(error.status).toBe(422);
    // Legítimo interesse registrado à mão (não é o registro da integração com o Margens) não libera, nem com a
    // configuração ligada: ver o bloco "legítimo interesse" abaixo.
    seed({ consent: { legalBasis: 'LEGITIMATE_INTEREST' } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
    seed({ outreach: LEGITIMATE_INTEREST_ON, consent: { legalBasis: 'LEGITIMATE_INTEREST', recordedById: 'user-1', phoneHash: hashOf('+5511988887777') } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS', { legitimateInterestEnabled: true });
    seed({ consent: { revokedAt: ago(HOUR) } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
    seed({ consent: { consentText: '   ' } });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
  });

  it('aceita o telefone autorizado pela Kitvox na pré-checagem e no despacho e registra a origem do envio', async () => {
    const db = seed({ consent: false });
    await expect(evaluate({ ticketId: null, kitvoxAuthorization: KITVOX_AUTHORIZATION })).resolves.toMatchObject({
      kind: 'FIRST_CONTACT', legalBasis: { basis: 'KITVOX_AUTHORIZATION' }, reserved: false,
    });
    const decision = await evaluate({ phase: 'dispatch', kitvoxAuthorization: KITVOX_AUTHORIZATION });
    expect(decision.reserved).toBe(true);
    await recordOutreachSendOutcome({ decision, messageId: 'kitvox-message' });
    expect(db.events).toContainEqual(expect.objectContaining({
      type: 'FIRST_CONTACT_SENT', messageId: 'kitvox-message',
      details: { legalBasis: 'KITVOX_AUTHORIZATION', kitvoxCredentialId: 'credential-1', kitvoxEventKey: 'wa-hook:test' },
    }));
    expect(db.consents).toHaveLength(0);
  });

  it('valida o telefone e o opt-out mesmo com autorização da Kitvox', async () => {
    const db = seed({ consent: false });
    const dispatch = { kitvoxAuthorization: KITVOX_AUTHORIZATION, phase: 'dispatch' } as const;
    db.contacts[0]!.primaryPhone = '+5511977776666';
    await expect(evaluate(dispatch)).rejects.toThrow('O telefone do contato mudou');
    db.contacts[0]!.primaryPhone = '+5511988887777';
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hashOf(KITVOX_AUTHORIZATION.phone), reason: 'OPT_OUT', createdAt: ago(DAY), expiresAt: null });
    await expectBlocked(evaluate(dispatch), 'CONTACT_OPTED_OUT');
  });

  it('distingue a autorização da Kitvox do aceite direto exigido para um beneficiário do INSS', async () => {
    seed({ consent: false, contact: { isInssBeneficiary: true, inssBenefitGrantedAt: ago(400 * DAY) } });
    await expectBlocked(evaluate({ kitvoxAuthorization: KITVOX_AUTHORIZATION }), 'INSS_CONTACT_RESTRICTED', {
      reason: 'CONSENT_NOT_DIRECT', legalBasis: 'KITVOX_AUTHORIZATION',
    });
  });

  it('3: o aceite vale para o TELEFONE — consentimento com telefone registrado só libera o telefone principal atual', async () => {
    // Aceite dado para o telefone principal: libera.
    const db = seed({ consent: { phoneHash: hashOf('+5511988887777'), phoneLast4: '7777' } });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });

    // O principal mudou (troca pelo CRM, ou o contato de um vínculo venceu e outro número assumiu): não libera mais.
    db.contacts[0]!.primaryPhone = '+5511977776666';
    const error = await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS', { reason: 'CONSENT_FOR_ANOTHER_PHONE', consentPhoneLast4: '7777' });
    expect(error.status).toBe(422);
    expect(db.events.at(-1)).toMatchObject({ type: 'BLOCKED', code: 'MISSING_LEGAL_BASIS' });
    // O aceite não foi revogado nem apagado: só não vale para este número.
    expect(db.consents[0]).toMatchObject({ revokedAt: null });

    // Voltando ao telefone do aceite, volta a liberar; a mesma pessoa escrita de outra forma é o mesmo telefone.
    db.contacts[0]!.primaryPhone = '11988887777';
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
  });

  it('3: um novo aceite para o telefone atual libera, mesmo havendo aceite mais recente para outro número', async () => {
    const db = seed({ consent: { phoneHash: hashOf('+5511988887777'), phoneLast4: '7777', createdAt: ago(20 * DAY) } });
    db.consents.push({
      id: 'consent-2',
      tenantId: 't1',
      contactId: 'c1',
      legalBasis: 'CONSENT',
      sourceType: 'DIRECT',
      source: 'ligação',
      collectedAt: ago(DAY),
      consentText: 'Aceito receber contato da ACME pelo WhatsApp.',
      revokedAt: null,
      createdAt: ago(DAY),
      phoneHash: hashOf('+5511966665555'),
      phoneLast4: '5555',
    });
    // Principal = 7777: vale o aceite antigo dado para ele, não o mais novo (de outro número).
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
    db.contacts[0]!.primaryPhone = '+5511966665555';
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
    db.contacts[0]!.primaryPhone = '+5511955554444';
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS', { reason: 'CONSENT_FOR_ANOTHER_PHONE' });
  });

  it('3: consentimento antigo, sem telefone registrado, mantém o comportamento anterior (vale para o contato)', async () => {
    const db = seed({ consent: { phoneHash: null, phoneLast4: null } });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
    db.contacts[0]!.primaryPhone = '+5511977776666';
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
    // Sem nenhum consentimento, a recusa não fala em "outro telefone".
    seed({ consent: false });
    const error = await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
    expect(error.details).not.toHaveProperty('reason');
  });

  it('0: contato vindo do Margens com o prazo vencido — aplica o vencimento e recusa se o telefone principal saiu (409)', async () => {
    const db = seed();
    const expireContactChannels = vi.fn(async () => ({ applied: true, primaryPhoneRemoved: true }));
    const input = { tenantId: 't1', ticketId: 'ticket-1', contactId: 'c1', instanceId: 'i1', content: { text: GOOD_TEXT, hasMedia: false }, now: new Date() };

    const error = await expectBlocked(evaluateSendPolicy(input, { brokerFetcher: brokerOk, expireContactChannels }), 'CONTACT_DATA_EXPIRED', {
      reason: 'MARGENS_CONTACT_EXPIRED',
    });
    expect(error.status).toBe(409);
    expect(expireContactChannels).toHaveBeenCalledWith({ tenantId: 't1', contactId: 'c1', now: input.now });
    expect(db.events.at(-1)).toMatchObject({ type: 'BLOCKED', code: 'CONTACT_DATA_EXPIRED', contactId: 'c1' });

    // Vencimento aplicado sem tirar o principal (telefone com conversa, ou do CRM): o envio segue as demais regras.
    expireContactChannels.mockResolvedValue({ applied: true, primaryPhoneRemoved: false });
    await expect(evaluateSendPolicy(input, { brokerFetcher: brokerOk, expireContactChannels })).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
  });

  it('0: a resposta dentro da janela de 24 h não passa pelo vencimento (telefone com conversa não vence)', async () => {
    const db = seed();
    addInbound(db, ago(2 * HOUR));
    const expireContactChannels = vi.fn(async () => ({ applied: true, primaryPhoneRemoved: true }));
    await expect(
      evaluateSendPolicy(
        { tenantId: 't1', ticketId: 'ticket-1', contactId: 'c1', instanceId: 'i1', content: { text: GOOD_TEXT, hasMedia: false }, now: new Date() },
        { brokerFetcher: brokerOk, expireContactChannels }
      )
    ).resolves.toMatchObject({ kind: 'REPLY' });
    expect(expireContactChannels).not.toHaveBeenCalled();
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

  it('9: libera somente o telefone e o pareamento que receberam aprovação operacional', async () => {
    const phoneNumber = '5511966665555';
    const firstConnectedAt = ago(2 * HOUR).toISOString();
    const instanceOutreach = { ...freshState(), phoneNumber, firstConnectedAt };
    const db = seed({ instanceOutreach });
    db.instances[0]!.phoneNumber = phoneNumber;
    addEvent(db, 'SETTINGS_CHANGED', ago(60_000), {
      code: 'NUMBER_AGE_APPROVED',
      details: { phoneHash: hashOf(phoneNumber), firstConnectedAt },
    });

    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });

    db.instances.push({ id: 'i2', tenantId: 't1', brokerId: 'broker-2', phoneNumber, metadata: { outreach: instanceOutreach } });
    await expectBlocked(evaluate({ instanceId: 'i2' }), 'NUMBER_TOO_NEW');

    db.instances[0]!.metadata = { outreach: { ...instanceOutreach, firstConnectedAt: ago(30_000).toISOString() } };
    await expectBlocked(evaluate(), 'NUMBER_TOO_NEW');

    const otherPhoneNumber = '5511966669999';
    db.instances[0]!.phoneNumber = otherPhoneNumber;
    db.instances[0]!.metadata = { outreach: { ...instanceOutreach, phoneNumber: otherPhoneNumber } };
    await expectBlocked(evaluate(), 'NUMBER_TOO_NEW');
  });

  it('10: trata 0/0 com ciclo no início da época Unix e status NONE como ausência de cota', async () => {
    const stateWithoutQuota = { ...freshState(), capStatus: 'NONE', quotaTotal: 0, quotaUsed: 0 };
    seed({ instanceOutreach: { ...stateWithoutQuota, cycleEndsAt: '1970-01-01T00:00:01.000Z' } });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });

    seed({ instanceOutreach: { ...stateWithoutQuota, cycleEndsAt: new Date(NOW.getTime() + DAY).toISOString() } });
    await expectBlocked(evaluate(), 'OUTREACH_DAILY_CAP_REACHED', { limit: 0, factors: ['QUOTA'] });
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

describe('teto diário de primeiros contatos do tenant (soma de todos os números)', () => {
  const addInstance = (db: FakeDb, id: string, outreach: Record<string, unknown> = freshState()) =>
    db.instances.push({ id, tenantId: 't1', brokerId: `broker-${id}`, metadata: { outreach } });
  const addContact = (db: FakeDb, id: string) => {
    db.contacts.push({ ...db.contacts[0]!, id, primaryPhone: `+55119${id.replace(/\D/g, '').padStart(8, '7')}` });
    db.consents.push({ ...db.consents[0]!, id: `consent-${id}`, contactId: id });
  };
  /** Primeiros contatos já enviados hoje por um número (com resposta, para a saúde do número não interferir). */
  const sentToday = (db: FakeDb, instanceId: string, count: number, startAgo = 3 * HOUR) => {
    for (let index = 0; index < count; index += 1) {
      const contactId = `${instanceId}-other-${index}`;
      addEvent(db, 'FIRST_CONTACT_SENT', ago(startAgo - index * 1_000), { instanceId, contactId });
      addInbound(db, ago(HOUR), { instanceId, contactId, ticketId: `t-${contactId}` });
    }
  };
  /** Serializa o $transaction como os advisory locks (instância + tenant) fariam. */
  const serializeTransactions = () => {
    let chain: Promise<unknown> = Promise.resolve();
    (state.prisma as Record<string, unknown>).$transaction = (fn: (tx: unknown) => Promise<unknown>) => {
      const run = chain.then(() => fn(state.prisma));
      chain = run.catch(() => undefined);
      return run;
    };
  };

  it('padrão 80/dia: vários números não multiplicam o volume — o número com orçamento livre é barrado pelo teto do tenant', async () => {
    const db = seed();
    addInstance(db, 'i2');
    addInstance(db, 'i3');
    sentToday(db, 'i2', 40);
    sentToday(db, 'i3', 39);
    // 79 no tenant, nenhum por i1: passa.
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });

    sentToday(db, 'i3', 1, 2 * HOUR);
    const error = await expectBlocked(evaluate(), 'OUTREACH_TENANT_DAILY_CAP_REACHED', {
      limit: 80,
      used: 80,
      resetAt: '2026-11-25T03:00:00.000Z',
    });
    expect(error.status).toBe(429);
    // Código próprio registrado em OutreachEvent (não se confunde com o orçamento do número).
    expect(db.events.filter((event) => event.type === 'BLOCKED')).toEqual([
      expect.objectContaining({
        code: 'OUTREACH_TENANT_DAILY_CAP_REACHED',
        instanceId: 'i1',
        contactId: 'c1',
        details: expect.objectContaining({ limit: 80, used: 80, kind: 'FIRST_CONTACT', phase: 'precheck' }),
      }),
    ]);
    // Respostas e reengajamento não entram no teto.
    addInbound(db, ago(HOUR));
    await expect(evaluate()).resolves.toMatchObject({ kind: 'REPLY' });
  });

  it('só conta o dia corrente do próprio tenant, e só FIRST_CONTACT_SENT', async () => {
    const db = seed({ outreach: { ...ENABLED_OUTREACH, limits: { tenantDailyCap: 3 } } });
    addInstance(db, 'i2');
    sentToday(db, 'i2', 2);
    addEvent(db, 'FIRST_CONTACT_SENT', ago(DAY), { instanceId: 'i2', contactId: 'ontem' });
    addEvent(db, 'FIRST_CONTACT_SENT', ago(2 * HOUR), { instanceId: 'i9', contactId: 'outro', tenantId: 't2' });
    addEvent(db, 'REENGAGEMENT_SENT', ago(2 * HOUR), { instanceId: 'i2', contactId: 'reengajado' });
    addEvent(db, 'BLOCKED', ago(2 * HOUR), { instanceId: 'i2', contactId: 'bloqueado' });
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });

    sentToday(db, 'i2', 1, 2 * HOUR);
    await expectBlocked(evaluate(), 'OUTREACH_TENANT_DAILY_CAP_REACHED', { limit: 3, used: 3 });
    // No dia seguinte (fuso do tenant) o teto zera.
    vi.setSystemTime(new Date('2026-11-25T14:00:00.000Z'));
    await expect(evaluate()).resolves.toMatchObject({ kind: 'FIRST_CONTACT' });
  });

  it('o orçamento do número continua valendo e vem antes (checagem 10 → 10b)', async () => {
    const db = seed({ outreach: { ...ENABLED_OUTREACH, limits: { tenantDailyCap: 20 } }, instanceOutreach: { ...freshState(), firstConnectedAt: ago(5 * DAY).toISOString() } });
    sentToday(db, 'i1', 20);
    await expectBlocked(evaluate(), 'OUTREACH_DAILY_CAP_REACHED', { limit: 20, used: 20 });
  });

  it('despacho: números diferentes disputando a última vaga do tenant — só um passa (mesma atomicidade da reserva por número)', async () => {
    const db = seed({ outreach: { ...ENABLED_OUTREACH, limits: { tenantDailyCap: 5 } } });
    addInstance(db, 'i2');
    addInstance(db, 'i3');
    addContact(db, 'c2');
    sentToday(db, 'i3', 4);
    serializeTransactions();

    const results = await Promise.allSettled([
      evaluate({ phase: 'dispatch' }),
      evaluate({ phase: 'dispatch', contactId: 'c2', instanceId: 'i2' }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    // Não é ritmo (são números diferentes): é a vaga reservada pelo outro número, ainda no transporte.
    expect(rejected.reason).toMatchObject({ code: 'OUTREACH_TENANT_DAILY_CAP_REACHED', details: expect.objectContaining({ limit: 5, used: 5 }) });
    expect(db.events.filter((event) => event.type === 'BLOCKED').map((event) => [event.code, (event.details as { phase: string }).phase])).toEqual([
      ['OUTREACH_TENANT_DAILY_CAP_REACHED', 'dispatch'],
    ]);
  });

  it('despacho: a reserva de outro número conta uma vez só — vira o FIRST_CONTACT_SENT dela, ou deixa de contar se o envio falhou', async () => {
    const db = seed({ outreach: { ...ENABLED_OUTREACH, limits: { tenantDailyCap: 5 } } });
    addInstance(db, 'i2');
    addInstance(db, 'i3');
    addContact(db, 'c2');
    sentToday(db, 'i3', 3);

    // i1 reserva a 4ª vaga; o envio ainda está no transporte.
    await expect(evaluate({ phase: 'dispatch' })).resolves.toMatchObject({ reserved: true });
    // O transporte aceitou: a reserva vira evento e conta UMA vez (4 de 5) — i2 ainda tem a 5ª vaga.
    vi.setSystemTime(new Date(NOW.getTime() + 2_000));
    addEvent(db, 'FIRST_CONTACT_SENT', new Date(), { instanceId: 'i1', contactId: 'c1' });
    await expect(evaluate({ phase: 'dispatch', contactId: 'c2', instanceId: 'i2' })).resolves.toMatchObject({ reserved: true });
    // Agora são 4 enviados + a reserva de i2 em andamento: i3 não passa.
    addContact(db, 'c3');
    await expectBlocked(evaluate({ phase: 'dispatch', contactId: 'c3', instanceId: 'i3' }), 'OUTREACH_TENANT_DAILY_CAP_REACHED', { used: 5 });
    // O envio de i2 falhou de vez (nenhum FIRST_CONTACT_SENT): passados 5 min a reserva deixa de segurar a vaga.
    vi.setSystemTime(new Date(NOW.getTime() + 2_000 + 5 * 60_000));
    await expect(evaluate({ phase: 'dispatch', contactId: 'c3', instanceId: 'i3' })).resolves.toMatchObject({ reserved: true });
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

describe('legítimo interesse (leads do Margens) na checagem 3', () => {
  const PRIMARY = '+5511988887777';
  /** Registro como o que a integração grava (services/integrations/margens/legitimate-interest.ts). */
  const legitimateInterest = (overrides: Record<string, unknown> = {}) => ({
    id: 'li-1',
    tenantId: 't1',
    contactId: 'c1',
    legalBasis: 'LEGITIMATE_INTEREST',
    sourceType: 'PARTNER',
    source: 'Margens (legítimo interesse) · vínculo vin_001 · convênio Governo de Teste [conv_go] · margem lida em 24/11/2026',
    collectedAt: ago(DAY),
    consentText: 'Base legal: legítimo interesse (LGPD, art. 7º, IX) para o primeiro contato com lead encaminhado pelo Margens.',
    consentVersion: MARGENS_LEGITIMATE_INTEREST_VERSION,
    evidenceUrl: null,
    recordedById: null,
    phoneHash: hashOf(PRIMARY),
    phoneLast4: '7777',
    revokedAt: null,
    createdAt: ago(DAY),
    ...overrides,
  });
  const seedWith = ({ enabled = true, record = {} as Record<string, unknown> | null, contact = {} as Record<string, unknown> } = {}) => {
    const db = seed({ outreach: enabled ? LEGITIMATE_INTEREST_ON : ENABLED_OUTREACH, consent: false, contact });
    if (record) db.consents.push(legitimateInterest(record));
    return db;
  };

  it('configuração desligada (padrão): o registro não libera e a recusa orienta a ligar a configuração', async () => {
    const db = seedWith({ enabled: false });
    const error = await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS', { reason: 'LEGITIMATE_INTEREST_DISABLED', legitimateInterestEnabled: false });
    expect(error.status).toBe(422);
    expect(error.message).toMatch(/legítimo interesse está desligada/);
    expect(error.message).toMatch(/administrador/);
    expect(db.events.at(-1)).toMatchObject({ type: 'BLOCKED', code: 'MISSING_LEGAL_BASIS' });
  });

  it('configuração ligada + registro preso ao telefone principal: libera o primeiro contato e diz qual base legal', async () => {
    seedWith();
    await expect(evaluate()).resolves.toMatchObject({
      kind: 'FIRST_CONTACT',
      legalBasis: { basis: 'LEGITIMATE_INTEREST', recordId: 'li-1', reference: LEGAL_OPINION },
    });
  });

  it('o registro vale para o TELEFONE: principal trocado não libera; voltando ao telefone, volta a liberar', async () => {
    const db = seedWith();
    db.contacts[0]!.primaryPhone = '+5511977776666';
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS', { reason: 'LEGITIMATE_INTEREST_FOR_ANOTHER_PHONE', legitimateInterestPhoneLast4: '7777' });
    db.contacts[0]!.primaryPhone = '11988887777';
    await expect(evaluate()).resolves.toMatchObject({ legalBasis: { basis: 'LEGITIMATE_INTEREST' } });
    // Contato sem telefone principal: nada a liberar.
    db.contacts[0]!.primaryPhone = null;
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
  });

  it.each([
    ['revogado', { revokedAt: ago(HOUR) }],
    ['registrado à mão (com usuário)', { recordedById: 'user-1' }],
    ['sem a marca da integração', { consentVersion: null }],
    ['origem que não é parceiro', { sourceType: 'DIRECT' }],
    ['sem telefone registrado', { phoneHash: null, phoneLast4: null }],
  ])('registro %s não libera', async (_label, overrides) => {
    seedWith({ record: overrides });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
  });

  it('consentimento vale antes do legítimo interesse (e o evento diz CONSENT)', async () => {
    const db = seedWith();
    db.consents.push({
      id: 'consent-9',
      tenantId: 't1',
      contactId: 'c1',
      legalBasis: 'CONSENT',
      sourceType: 'DIRECT',
      source: 'ligação',
      collectedAt: ago(DAY),
      consentText: 'Aceito receber contato da ACME pelo WhatsApp.',
      revokedAt: null,
      createdAt: ago(DAY),
      phoneHash: hashOf(PRIMARY),
      phoneLast4: '7777',
    });
    await expect(evaluate()).resolves.toMatchObject({ legalBasis: { basis: 'CONSENT', recordId: 'consent-9', reference: null } });
  });

  it('INSS continua exigindo consentimento DIRECT: o legítimo interesse não basta para beneficiário', async () => {
    seedWith({ contact: { isInssBeneficiary: true, inssBenefitGrantedAt: ago(400 * DAY) } });
    await expectBlocked(evaluate(), 'INSS_CONTACT_RESTRICTED', { reason: 'CONSENT_NOT_DIRECT', sourceType: null, legalBasis: 'LEGITIMATE_INTEREST' });
    seedWith({ contact: { isInssBeneficiary: true, inssBenefitGrantedAt: null } });
    await expectBlocked(evaluate(), 'INSS_CONTACT_RESTRICTED', { reason: 'MISSING_BENEFIT_GRANT_DATE' });
  });

  it('as demais checagens continuam iguais e na mesma ordem', async () => {
    // 1: outreach desligado vem antes de tudo.
    seed({ outreach: { ...LEGITIMATE_INTEREST_ON, enabled: false }, consent: false }).consents.push(legitimateInterest());
    await expectBlocked(evaluate(), 'OUTREACH_DISABLED');
    // 2: supressão/opt-out antes da base legal.
    let db = seedWith();
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hashOf(PRIMARY), reason: 'OPT_OUT', createdAt: ago(DAY), expiresAt: null });
    await expectBlocked(evaluate(), 'CONTACT_OPTED_OUT');
    db.suppressions.splice(0, 1, { id: 's2', tenantId: 't1', phoneHash: hashOf(PRIMARY), reason: 'NAO_ME_PERTURBE', createdAt: ago(DAY), expiresAt: null });
    await expectBlocked(evaluate(), 'CONTACT_SUPPRESSED', { reason: 'NAO_ME_PERTURBE' });
    db.suppressions.splice(0, 1, { id: 's3', tenantId: 't1', phoneHash: hashOf(PRIMARY), reason: 'DECEASED', createdAt: ago(DAY), expiresAt: null });
    await expectBlocked(evaluate(), 'CONTACT_SUPPRESSED', { reason: 'DECEASED' });
    // 5: horário.
    seedWith();
    vi.setSystemTime(new Date('2026-11-22T14:00:00.000Z')); // domingo
    await expectBlocked(evaluate(), 'OUTSIDE_CONTACT_HOURS');
    vi.setSystemTime(NOW);
    // 6: frequência.
    db = seedWith();
    addEvent(db, 'FIRST_CONTACT_SENT', ago(HOUR));
    await expectBlocked(evaluate(), 'CONTACT_FOLLOW_UP_TOO_SOON');
    // 10b: teto do tenant.
    db = seed({ outreach: { ...LEGITIMATE_INTEREST_ON, limits: { tenantDailyCap: 1 } }, consent: false });
    db.consents.push(legitimateInterest());
    addEvent(db, 'FIRST_CONTACT_SENT', ago(HOUR), { instanceId: 'i2', contactId: 'c9' });
    await expectBlocked(evaluate(), 'OUTREACH_TENANT_DAILY_CAP_REACHED');
    // 12: conteúdo com identificação da empresa e SAIR.
    seedWith();
    await expectBlocked(evaluate({ content: { text: 'Oi, tudo bem? Tenho uma proposta para você.', hasMedia: false } }), 'FIRST_MESSAGE_NONCOMPLIANT');
  });

  it('o FIRST_CONTACT_SENT registra a base legal e a referência do parecer, sem dado pessoal', async () => {
    const db = seedWith();
    const decision = await evaluate({ phase: 'dispatch' });
    expect(decision).toMatchObject({ reserved: true, legalBasis: { basis: 'LEGITIMATE_INTEREST' } });
    await recordOutreachSendOutcome({ decision, messageId: 'm1' });
    const sent = db.events.find((event) => event.type === 'FIRST_CONTACT_SENT')!;
    expect(sent.details).toEqual({ legalBasis: 'LEGITIMATE_INTEREST', legalBasisRecordId: 'li-1', legalOpinionReference: LEGAL_OPINION });
    expect(JSON.stringify(sent.details)).not.toMatch(/98888|7777/);

    // Com consentimento: base CONSENT, sem referência de parecer.
    const consentDb = seed();
    const consentDecision = await evaluate({ phase: 'dispatch' });
    await recordOutreachSendOutcome({ decision: consentDecision, messageId: 'm2' });
    expect(consentDb.events.find((event) => event.type === 'FIRST_CONTACT_SENT')!.details).toEqual({
      legalBasis: 'CONSENT',
      legalBasisRecordId: 'consent-1',
    });
  });

  it('opt-out (do contato ou do telefone) revoga também o legítimo interesse, e o envio deixa de ser liberado', async () => {
    let db = seedWith();
    await revokeActiveConsents('t1', 'c1', NOW);
    expect(db.consents[0]).toMatchObject({ legalBasis: 'LEGITIMATE_INTEREST', revokedAt: NOW });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');

    db = seedWith();
    expect(await revokeConsentsForPhone('t1', PRIMARY, NOW)).toBe(1);
    expect(db.consents[0]).toMatchObject({ revokedAt: NOW });
    await expectBlocked(evaluate(), 'MISSING_LEGAL_BASIS');
  });
});

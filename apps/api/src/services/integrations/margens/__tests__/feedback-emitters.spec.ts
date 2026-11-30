import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from './fake-prisma';
import { contacts, handoffEvent, margin, marginUpdatedEvent, NOW, PERSON_KEY_2, phone, PHONE_A, PHONE_B, suppressedEvent, vinculo } from './fixtures';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../lib/socket-registry', () => ({ emitToTenant: vi.fn(), emitToTicket: vi.fn(), emitToUser: vi.fn() }));

import { logger } from '../../../../config/logger';
import { recordLossReasonForContact, setLeadStage } from '../../../leads/lead-stage-service';
import { handleInboundOptOut } from '../../../outreach/opt-out-service';
import { recordOutreachSendFailure, recordOutreachSendOutcome, type SendPolicyDecision } from '../../../outreach/policy';
import { DEFAULT_OUTREACH_SETTINGS } from '../../../outreach/settings';
import { readFeedbackPage } from '../feedback';
import { emitContactOptedOut, emitContactReplied, toMarginProduct } from '../feedback-emitters';
import { processMargensEvents } from '../process-events';
import { loadContactVinculos, requestMarginRefresh } from '../vinculos';

type Row = Record<string, unknown>;

const HOUR = 3_600_000;

const handoff = async (event: Row = handoffEvent(), tenantId = 't1'): Promise<string> => {
  const { results } = await processMargensEvents(tenantId, [event], { now: NOW });
  expect(results[0]!.status).toBe('applied');
  const externalId = ((event.data as Row).vinculo as Row).vinculoId;
  return state.db.vinculos.find((row) => row.tenantId === tenantId && row.externalId === externalId)!.contactId as string;
};

/** Segunda pessoa do tenant (vin_002, PHONE_B). */
const handoffSecond = () =>
  handoff(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', personKey: PERSON_KEY_2, matricula: '000999' }), contacts: contacts([phone(PHONE_B)]) }));

const outsider = async (data: Row = {}) => {
  const contact = (await state.prisma.contact!.create({ data: { tenantId: 't1', fullName: 'Contato Sem Vínculo', primaryPhone: '+5562991119999', ...data } })) as Row;
  const lead = (await state.prisma.lead!.create({ data: { tenantId: 't1', contactId: contact.id, source: 'WHATSAPP' } })) as Row;
  return { contactId: contact.id as string, leadId: lead.id as string };
};

const queue = (type?: string) => state.db.feedbackEvents.filter((row) => !type || row.type === type);
const payloads = (type: string) => queue(type).map((row) => row.payload);
const leadOf = (contactId: string) => state.db.leads.find((row) => row.contactId === contactId)!;

const decision = (contactId: string, overrides: Partial<SendPolicyDecision> = {}): SendPolicyDecision => ({
  kind: 'FIRST_CONTACT',
  tenantId: 't1',
  contactId,
  instanceId: 'i1',
  phone: PHONE_A,
  reserved: true,
  ...overrides,
});

const optOut = (contactId: string, text: string, messageId: string, phone: string | null = PHONE_A) =>
  handleInboundOptOut({
    tenantId: 't1',
    ticketId: 'ticket-1',
    contactId,
    instanceId: 'i1',
    phone,
    messageId,
    text,
    sendMessage: vi.fn(async () => ({})),
    loadSettings: async () => DEFAULT_OUTREACH_SETTINGS,
    now: new Date(),
  });

let db: FakeDb;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.mocked(logger.error).mockClear();
  db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  state.db = db;
  state.prisma = createFakePrisma(db);
});
afterEach(() => vi.useRealTimers());

describe('outreach.sent', () => {
  it('primeiro contato e reengajamento aceitos pelo transporte viram evento; resposta e resultado incerto não', async () => {
    const contactId = await handoff();

    await recordOutreachSendOutcome({ decision: decision(contactId), messageId: 'msg-1' });
    await recordOutreachSendOutcome({ decision: decision(contactId, { kind: 'REENGAGEMENT' }), messageId: 'msg-2' });
    await recordOutreachSendOutcome({ decision: decision(contactId, { kind: 'REPLY' }), messageId: 'msg-3' });
    await recordOutreachSendOutcome({ decision: decision(contactId), messageId: 'msg-4', uncertain: true });
    await recordOutreachSendOutcome({ decision: null, messageId: 'msg-5' });

    expect(payloads('outreach.sent')).toEqual([
      { channel: 'WHATSAPP', kind: 'FIRST_CONTACT', vinculoIds: ['vin_001'] },
      { channel: 'WHATSAPP', kind: 'REENGAGEMENT', vinculoIds: ['vin_001'] },
    ]);
    expect(queue()).toHaveLength(2);
    // O orçamento interno continua contando o envio incerto (lado conservador); só o retorno ao Margens fica de fora.
    expect(db.outreachEvents.filter((row) => row.type === 'FIRST_CONTACT_SENT')).toHaveLength(2);
  });

  it('o mesmo envio registrado duas vezes gera um evento só; contato sem vínculo do Margens não gera nenhum', async () => {
    const contactId = await handoff();
    const other = await outsider();
    await recordOutreachSendOutcome({ decision: decision(contactId), messageId: 'msg-1' });
    await recordOutreachSendOutcome({ decision: decision(contactId), messageId: 'msg-1' });
    await recordOutreachSendOutcome({ decision: decision(other.contactId), messageId: 'msg-2' });
    expect(queue()).toHaveLength(1);
  });

  it('falha ao gravar o evento não derruba o envio: o FIRST_CONTACT_SENT fica e nada é lançado', async () => {
    const contactId = await handoff();
    state.prisma.failNext('integrationFeedbackEvent', 'createMany', new Error('banco indisponível'));
    await expect(recordOutreachSendOutcome({ decision: decision(contactId), messageId: 'msg-1' })).resolves.toBeUndefined();
    expect(db.outreachEvents.filter((row) => row.type === 'FIRST_CONTACT_SENT')).toHaveLength(1);
    expect(queue()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith('integrations.margens.feedback.emit_failed', expect.objectContaining({ types: ['outreach.sent'] }));
  });
});

describe('contact.replied', () => {
  it('no máximo um por contato a cada 24 h (sem inundar), por contato', async () => {
    const first = await handoff();
    const second = await handoffSecond();

    expect(await emitContactReplied({ tenantId: 't1', contactId: first, messageId: 'in-1' })).toBe(1);
    vi.setSystemTime(new Date(NOW.getTime() + 5 * 60_000));
    expect(await emitContactReplied({ tenantId: 't1', contactId: first, messageId: 'in-2' })).toBe(0);
    vi.setSystemTime(new Date(NOW.getTime() + 23 * HOUR + 59 * 60_000));
    expect(await emitContactReplied({ tenantId: 't1', contactId: first, messageId: 'in-3' })).toBe(0);
    // Outro contato tem a própria janela.
    expect(await emitContactReplied({ tenantId: 't1', contactId: second, messageId: 'in-4' })).toBe(1);
    // Passadas 24 h do primeiro evento, a próxima resposta volta a contar.
    vi.setSystemTime(new Date(NOW.getTime() + 24 * HOUR + 1_000));
    expect(await emitContactReplied({ tenantId: 't1', contactId: first, messageId: 'in-5' })).toBe(1);

    expect(queue('contact.replied').map((row) => [row.contactId, row.ref])).toEqual([
      [first, 'message:in-1'],
      [second, 'message:in-4'],
      [first, 'message:in-5'],
    ]);
    expect(payloads('contact.replied')[0]).toEqual({ channel: 'WHATSAPP', vinculoIds: ['vin_001'] });
  });

  it('contato sem vínculo do Margens não gera evento; falha de banco não lança', async () => {
    const other = await outsider();
    expect(await emitContactReplied({ tenantId: 't1', contactId: other.contactId, messageId: 'in-1' })).toBe(0);
    const contactId = await handoff();
    state.prisma.failNext('integrationFeedbackEvent', 'findFirst', new Error('banco indisponível'));
    await expect(emitContactReplied({ tenantId: 't1', contactId, messageId: 'in-2' })).resolves.toBe(0);
    expect(queue()).toEqual([]);
  });
});

describe('contact.opted_out', () => {
  it('pedido de saída recebido pelo WhatsApp ("SAIR") vira OPT_OUT com os vínculos do contato; repetir não reemite', async () => {
    const contactId = await handoff();

    expect(await optOut(contactId, 'SAIR', 'in-1')).toMatchObject({ matched: true, suppressionCreated: true });
    expect(await optOut(contactId, 'sair', 'in-2')).toMatchObject({ matched: true, suppressionCreated: false });
    expect(await optOut(contactId, 'Bom dia, tudo bem?', 'in-3')).toEqual({ matched: false });

    expect(payloads('contact.opted_out')).toEqual([{ reason: 'OPT_OUT', vinculoIds: ['vin_001'] }]);
    expect(db.suppressions.map((row) => row.reason)).toEqual(['OPT_OUT']);
  });

  it('SEM ECO: a supressão que veio do próprio Margens (vinculo.suppressed) não volta para ele', async () => {
    const contactId = await handoff();
    const { results } = await processMargensEvents('t1', [suppressedEvent()], { now: NOW });
    expect(results[0]).toMatchObject({ status: 'applied' });
    expect(db.suppressions.map((row) => [row.reason, row.source])).toEqual([['OPT_OUT', 'margens:do_not_contact']]);
    expect(queue()).toEqual([]);

    // Nem quando a mesma pessoa, já suprimida pelo Margens, manda "SAIR" depois: a supressão já existia.
    expect(await optOut(contactId, 'SAIR', 'in-1')).toMatchObject({ matched: true, suppressionCreated: false });
    expect(queue()).toEqual([]);

    // Óbito informado pelo Margens também não ecoa.
    const second = await handoffSecond();
    await processMargensEvents('t1', [suppressedEvent({ vinculoId: 'vin_002', personKey: PERSON_KEY_2, reason: 'DECEASED', phones: [PHONE_B] })], { now: NOW });
    expect(db.contacts.find((row) => row.id === second)!.isBlocked).toBe(true);
    expect(queue()).toEqual([]);
  });

  it('pedido registrado pelo operador por telefone e denúncia alcançam todos os contatos do tenant com o número', async () => {
    const contactId = await handoff();
    await handoffSecond();

    expect(await emitContactOptedOut({ tenantId: 't1', reason: 'COMPLAINT', phone: '62 99111-0001', ref: 'suppression:s1' })).toBe(1);
    // Reprocessar o mesmo fato não repete; telefone sem contato ou de outro tenant não gera nada.
    expect(await emitContactOptedOut({ tenantId: 't1', reason: 'COMPLAINT', phone: PHONE_A, ref: 'suppression:s1' })).toBe(0);
    expect(await emitContactOptedOut({ tenantId: 't1', reason: 'OPT_OUT', phone: '+5562990000000', ref: 'suppression:s2' })).toBe(0);
    expect(await emitContactOptedOut({ tenantId: 't2', reason: 'OPT_OUT', phone: PHONE_A, ref: 'suppression:s3' })).toBe(0);

    expect(queue('contact.opted_out').map((row) => [row.contactId, row.payload])).toEqual([[contactId, { reason: 'COMPLAINT', vinculoIds: ['vin_001'] }]]);
  });

  it('sem telefone no contato o pedido ainda é reportado (pelo contato)', async () => {
    const contactId = await handoff();
    expect(await optOut(contactId, 'SAIR', 'in-1', null)).toMatchObject({ matched: true, suppressionCreated: false });
    expect(queue('contact.opted_out').map((row) => row.ref)).toEqual([`message:in-1:${contactId}`]);
  });
});

describe('contact.invalid_number', () => {
  it('número que não existe no WhatsApp (INVALID_TO no primeiro contato): NOT_ON_WHATSAPP só com o final do telefone', async () => {
    const contactId = await handoff();
    await recordOutreachSendFailure({ decision: decision(contactId), errorCode: 'INVALID_TO' });
    await recordOutreachSendFailure({ decision: decision(contactId), errorCode: 'INVALID_TO' });
    await recordOutreachSendFailure({ decision: decision(contactId), errorCode: 'RATE_LIMITED' });

    expect(payloads('contact.invalid_number')).toEqual([{ reason: 'NOT_ON_WHATSAPP', phoneLast4: '0001', vinculoIds: ['vin_001'] }]);
    expect(db.suppressions.map((row) => row.reason)).toEqual(['INVALID_NUMBER']);
  });

  it('perda por número errado: WRONG_PERSON junto com a mudança de etapa', async () => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', lossReason: 'numero_errado', reason: 'Atendeu outra pessoa', source: 'crm' });

    expect(leadOf(contactId)).toMatchObject({ stage: 'perdido', lostReason: 'numero_errado' });
    expect(payloads('contact.invalid_number')).toEqual([{ reason: 'WRONG_PERSON', phoneLast4: '0001', vinculoIds: ['vin_001'] }]);
    expect(payloads('lead.stage_changed')).toEqual([{ from: 'novo', to: 'perdido', lossReason: 'numero_errado', vinculoIds: ['vin_001'] }]);
  });
});

describe('lead.stage_changed e deal.won', () => {
  it('toda mudança de etapa vira evento, com from/to; mesma etapa não gera nada', async () => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'contato', source: 'inbox' });
    await setLeadStage({ tenantId: 't1', contactId, stage: 'contato', source: 'inbox' });
    await setLeadStage({ tenantId: 't1', contactId, stage: 'proposta', source: 'crm' });

    expect(payloads('lead.stage_changed')).toEqual([
      { from: 'novo', to: 'contato', vinculoIds: ['vin_001'] },
      { from: 'contato', to: 'proposta', vinculoIds: ['vin_001'] },
    ]);
    // Um evento por atividade de mudança de etapa.
    expect(queue('lead.stage_changed').map((row) => row.ref)).toEqual(
      db.leadActivities.filter((row) => row.type === 'STATUS_CHANGED').map((row) => `activity:${row.id}`)
    );
  });

  it.each([
    ['sem_interesse', 'sem_interesse'],
    ['numero_errado', 'numero_errado'],
    ['sem_margem', 'sem_margem'],
    ['falecido', 'falecido'],
    ['Fechou com a concorrência', 'concorrencia'],
  ])('perdido com o motivo %s grava o código %s no lead e o envia em lossReason', async (sent, code) => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', lossReason: sent, source: 'crm' });
    expect(leadOf(contactId).lostReason).toBe(code);
    expect(payloads('lead.stage_changed')).toEqual([{ from: 'novo', to: 'perdido', lossReason: code, vinculoIds: ['vin_001'] }]);
  });

  it('perdido só com texto livre vira `outro` (o texto fica na atividade); sem nada, sem lossReason; reciclar não leva motivo', async () => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', reason: 'Cliente parou de responder', source: 'crm' });
    expect(leadOf(contactId).lostReason).toBe('outro');
    expect(db.leadActivities.at(-1)).toMatchObject({ description: 'Cliente parou de responder', metadata: { lossReason: 'outro' } });
    await setLeadStage({ tenantId: 't1', contactId, stage: 'reciclar', source: 'crm' });

    const second = await handoffSecond();
    await setLeadStage({ tenantId: 't1', contactId: second, stage: 'perdido', source: 'inbox' });
    expect(leadOf(second).lostReason).toBeNull();

    expect(payloads('lead.stage_changed')).toEqual([
      { from: 'novo', to: 'perdido', lossReason: 'outro', vinculoIds: ['vin_001'] },
      { from: 'perdido', to: 'reciclar', vinculoIds: ['vin_001'] },
      { from: 'novo', to: 'perdido', vinculoIds: ['vin_002'] },
    ]);
  });

  it('ganho: deal.won com os campos do negócio que existirem (centavos) e closedAt', async () => {
    const contactId = await handoff();
    Object.assign(leadOf(contactId), { dealProduct: 'Empréstimo consignado', dealInstallmentCents: 45_678, dealReleasedCents: 1_234_567, dealTermMonths: 84, dealBank: 'Banco Teste' });
    await setLeadStage({ tenantId: 't1', contactId, stage: 'ganho', source: 'inbox' });

    expect(payloads('deal.won')).toEqual([
      { product: 'PAYROLL_LOAN', installmentCents: 45_678, termMonths: 84, releasedCents: 1_234_567, bank: 'Banco Teste', closedAt: NOW.toISOString(), vinculoIds: ['vin_001'] },
    ]);
    expect(payloads('lead.stage_changed')).toEqual([{ from: 'novo', to: 'ganho', vinculoIds: ['vin_001'] }]);

    // Sem nenhum campo informado, o evento sai só com closedAt; produto em texto livre desconhecido é omitido.
    const second = await handoffSecond();
    Object.assign(leadOf(second), { dealProduct: 'Portabilidade com troco' });
    await setLeadStage({ tenantId: 't1', contactId: second, stage: 'ganho', source: 'crm' });
    expect(payloads('deal.won')[1]).toEqual({ closedAt: NOW.toISOString(), vinculoIds: ['vin_002'] });
  });

  it('toMarginProduct: só código ou rótulo exato de produto', () => {
    expect(toMarginProduct('PAYROLL_LOAN')).toBe('PAYROLL_LOAN');
    expect(toMarginProduct(' cartão consignado ')).toBe('CREDIT_CARD');
    expect(toMarginProduct('Cartão benefício (saque)')).toBe('BENEFIT_WITHDRAWAL');
    expect(toMarginProduct('consignado')).toBeNull();
    expect(toMarginProduct(null)).toBeNull();
  });

  it('contato sem vínculo do Margens muda de etapa sem gerar evento', async () => {
    const other = await outsider();
    await setLeadStage({ tenantId: 't1', leadId: other.leadId, stage: 'ganho', source: 'crm' });
    await setLeadStage({ tenantId: 't1', leadId: (await outsider({ primaryPhone: '+5562991118888' })).leadId, stage: 'perdido', lossReason: 'numero_errado', source: 'crm' });
    expect(queue()).toEqual([]);
  });

  it('falha ao gravar o evento não derruba a mudança de etapa (mesma transação, atrás de SAVEPOINT)', async () => {
    const contactId = await handoff();
    state.prisma.failNext('integrationFeedbackEvent', 'createMany', new Error('banco indisponível'));

    const result = await setLeadStage({ tenantId: 't1', contactId, stage: 'proposta', source: 'crm' });

    expect(result).toMatchObject({ changed: true, stage: 'proposta' });
    expect(leadOf(contactId).stage).toBe('proposta');
    expect(db.leadActivities.filter((row) => row.type === 'STATUS_CHANGED')).toHaveLength(1);
    expect(queue()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith('integrations.margens.feedback.emit_failed', expect.objectContaining({ inTransaction: true }));
  });

  it('mudança de etapa recusada (transição inválida) não deixa evento', async () => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'ganho', source: 'crm' });
    const before = queue().length;
    await expect(setLeadStage({ tenantId: 't1', contactId, stage: 'proposta', source: 'crm' })).rejects.toThrow();
    expect(queue()).toHaveLength(before);
  });
});

describe('fechamento pelo Inbox (o motivo chega depois da etapa)', () => {
  it('grava o código em Lead.lostReason e completa o MESMO evento enquanto o Margens ainda não o buscou', async () => {
    const contactId = await handoff();
    // O web move para perdido (sem motivo) e depois fecha a conversa com "rótulo — observação".
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', source: 'inbox' });
    expect(leadOf(contactId).lostReason).toBeNull();

    expect(await recordLossReasonForContact({ tenantId: 't1', contactId, reason: 'Sem interesse — já contratou em outro lugar' })).toBe('sem_interesse');

    expect(leadOf(contactId).lostReason).toBe('sem_interesse');
    expect(payloads('lead.stage_changed')).toEqual([{ from: 'novo', to: 'perdido', lossReason: 'sem_interesse', vinculoIds: ['vin_001'] }]);
  });

  it('se o evento da etapa já foi buscado, sai um novo lead.stage_changed para perdido com o motivo', async () => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'contato', source: 'inbox' });
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', source: 'inbox' });
    vi.setSystemTime(new Date(NOW.getTime() + 120_000));
    const fetched = await readFeedbackPage('t1', { after: null, limit: 200 });
    expect(fetched.events.map((event) => event.data)).toEqual([
      { from: 'novo', to: 'contato', vinculoIds: ['vin_001'] },
      { from: 'contato', to: 'perdido', vinculoIds: ['vin_001'] },
    ]);

    expect(await recordLossReasonForContact({ tenantId: 't1', contactId, lossReason: 'numero_errado', reason: 'atendeu outra pessoa' })).toBe('numero_errado');

    const next = await readFeedbackPage('t1', { after: BigInt(fetched.nextCursor), limit: 200 });
    expect(next.events.map((event) => [event.type, event.data])).toEqual([
      ['lead.stage_changed', { from: 'contato', to: 'perdido', lossReason: 'numero_errado', vinculoIds: ['vin_001'] }],
      ['contact.invalid_number', { reason: 'WRONG_PERSON', phoneLast4: '0001', vinculoIds: ['vin_001'] }],
    ]);
    // O evento já entregue não foi alterado.
    expect(db.feedbackEvents.find((row) => row.id === fetched.events[1]!.id)!.payload).toEqual({ from: 'contato', to: 'perdido', vinculoIds: ['vin_001'] });
  });

  it('não mexe em lead que não está perdido, nem troca um código já gravado; texto livre não vira motivo', async () => {
    const contactId = await handoff();
    expect(await recordLossReasonForContact({ tenantId: 't1', contactId, lossReason: 'sem_margem' })).toBeNull();
    expect(leadOf(contactId)).toMatchObject({ stage: 'novo', lostReason: null });

    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', lossReason: 'sem_margem', source: 'crm' });
    expect(await recordLossReasonForContact({ tenantId: 't1', contactId, reason: 'Sem interesse' })).toBeNull();
    expect(leadOf(contactId).lostReason).toBe('sem_margem');

    const second = await handoffSecond();
    await setLeadStage({ tenantId: 't1', contactId: second, stage: 'perdido', source: 'inbox' });
    expect(await recordLossReasonForContact({ tenantId: 't1', contactId: second, reason: 'cliente resolvido, obrigado' })).toBeNull();
    expect(leadOf(second).lostReason).toBeNull();
    // Contato de outro tenant não é alcançado.
    expect(await recordLossReasonForContact({ tenantId: 't2', contactId: second, lossReason: 'outro' })).toBeNull();
  });

  it('nunca lança: erro de banco é registrado e o fechamento da conversa segue', async () => {
    const contactId = await handoff();
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', source: 'inbox' });
    state.prisma.failNext('lead', 'updateMany', new Error('banco indisponível'));
    await expect(recordLossReasonForContact({ tenantId: 't1', contactId, lossReason: 'outro' })).resolves.toBeNull();
    expect(leadOf(contactId).lostReason).toBeNull();
  });
});

describe('margin.refresh_requested', () => {
  const actor = { id: 'user-1', displayName: 'Ana Atendente' };

  it('registra o pedido só para o vínculo escolhido; novo pedido em menos de 24 h é recusado', async () => {
    const contactId = await handoff();
    await handoff(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_009', matricula: '000777' }) }));
    const target = db.vinculos.find((row) => row.externalId === 'vin_009')!;

    const first = await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: target.id as string, requestedBy: actor });
    expect(first).toEqual({ status: 'requested', requestedAt: NOW });
    expect(target.refreshRequestedAt).toEqual(NOW);
    expect(payloads('margin.refresh_requested')).toEqual([{ requestedBy: actor, vinculoIds: ['vin_009'] }]);

    vi.setSystemTime(new Date(NOW.getTime() + 23 * HOUR));
    const again = await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_009', requestedBy: actor });
    expect(again).toEqual({ status: 'already_requested', requestedAt: NOW, retryAt: new Date(NOW.getTime() + 24 * HOUR) });
    expect(queue('margin.refresh_requested')).toHaveLength(1);
    // O outro vínculo do mesmo contato tem o próprio prazo.
    expect((await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_001', requestedBy: actor })).status).toBe('requested');

    vi.setSystemTime(new Date(NOW.getTime() + 24 * HOUR));
    expect((await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_009', requestedBy: actor })).status).toBe('requested');
    expect(payloads('margin.refresh_requested').map((payload) => (payload as Row).vinculoIds)).toEqual([['vin_009'], ['vin_001'], ['vin_009']]);
  });

  it('vínculo de outro contato ou de outro tenant não é encontrado', async () => {
    const contactId = await handoff();
    const second = await handoffSecond();
    const vinculoId = db.vinculos.find((row) => row.externalId === 'vin_001')!.id as string;
    expect(await requestMarginRefresh({ tenantId: 't1', contactId: second, vinculoId, requestedBy: actor })).toEqual({ status: 'not_found' });
    expect(await requestMarginRefresh({ tenantId: 't2', contactId, vinculoId, requestedBy: actor })).toEqual({ status: 'not_found' });
    expect(await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'nao-existe', requestedBy: actor })).toEqual({ status: 'not_found' });
    expect(queue()).toEqual([]);
  });

  it('se o evento não puder ser gravado o pedido falha inteiro: nada fica marcado', async () => {
    const contactId = await handoff();
    state.prisma.failNext('integrationFeedbackEvent', 'createMany', new Error('banco indisponível'));
    await expect(requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_001', requestedBy: actor })).rejects.toThrow('banco indisponível');
    expect(db.vinculos[0]!.refreshRequestedAt).toBeNull();
    expect(queue()).toEqual([]);
  });

  it('refreshRequestedAt aparece na leitura dos vínculos e é limpo por um vinculo.margin_updated mais novo (não por um antigo)', async () => {
    const contactId = await handoff();
    await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_001', requestedBy: actor });
    expect((await loadContactVinculos('t1', contactId))!.items[0]!.refreshRequestedAt).toBe(NOW.toISOString());

    // Leitura igual à gravada (reenvio / fora de ordem): não muda nada, o pedido continua pendente.
    const stale = marginUpdatedEvent({ observedAt: '2026-11-24T12:00:00.000Z', margins: [margin()] });
    expect((await processMargensEvents('t1', [stale], { now: NOW })).results[0]!.status).toBe('applied');
    expect((await loadContactVinculos('t1', contactId))!.items[0]!.refreshRequestedAt).toBe(NOW.toISOString());

    expect((await processMargensEvents('t1', [marginUpdatedEvent()], { now: NOW })).results[0]!.status).toBe('applied');
    expect((await loadContactVinculos('t1', contactId))!.items[0]!.refreshRequestedAt).toBeNull();
    // Com o pedido atendido, um novo pode ser feito sem esperar as 24 h.
    expect((await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_001', requestedBy: actor })).status).toBe('requested');

    // Um reencaminhamento com a MESMA leitura não atende o pedido; com leitura mais nova, atende.
    await handoff(handoffEvent({ vinculo: vinculo({ observedAt: '2026-11-24T13:00:00.000Z', margins: [margin({ observedAt: '2026-11-24T13:00:00.000Z' })] }) }));
    expect(db.vinculos[0]!.refreshRequestedAt).toEqual(NOW);
    await handoff(handoffEvent({ vinculo: vinculo({ observedAt: '2026-11-24T13:45:00.000Z', margins: [margin({ observedAt: '2026-11-24T13:45:00.000Z' })] }) }));
    expect(db.vinculos[0]!.refreshRequestedAt).toBeNull();
  });
});

describe('o payload da fila não leva nome, CPF nem telefone', () => {
  it('depois de um atendimento completo, nenhuma linha contém dado pessoal do contato (só os 4 últimos dígitos)', async () => {
    const contactId = await handoff();
    await recordOutreachSendOutcome({ decision: decision(contactId), messageId: 'msg-1' });
    await emitContactReplied({ tenantId: 't1', contactId, messageId: 'in-1' });
    await setLeadStage({ tenantId: 't1', contactId, stage: 'proposta', source: 'crm' });
    await requestMarginRefresh({ tenantId: 't1', contactId, vinculoId: 'vin_001', requestedBy: { id: 'user-1', displayName: 'Ana Atendente' } });
    await recordOutreachSendFailure({ decision: decision(contactId), errorCode: 'INVALID_TO' });
    await setLeadStage({ tenantId: 't1', contactId, stage: 'perdido', lossReason: 'numero_errado', reason: 'Pessoa Sintética Um não mora mais lá', source: 'crm' });
    await optOut(contactId, 'SAIR', 'in-2');

    expect([...new Set(queue().map((row) => row.type))].sort()).toEqual([
      'contact.invalid_number',
      'contact.opted_out',
      'contact.replied',
      'lead.stage_changed',
      'margin.refresh_requested',
      'outreach.sent',
    ]);
    const { events } = await readFeedbackPage('t1', { after: null, limit: 200 });
    const served = JSON.stringify(events);
    const stored = JSON.stringify(queue().map((row) => row.payload));
    for (const text of [served, stored]) {
      expect(text).not.toContain('5562991110001');
      expect(text).not.toContain('991110001');
      expect(text).not.toContain('Pessoa Sintética');
      expect(text).not.toContain('111.222');
      expect(text).not.toContain('000123'); // matrícula
      expect(text).not.toMatch(/"(name|fullName|nameSeen|cpf|cpfMasked|document|phone|phoneE164|phones|email)"/);
    }
    // O que é servido não expõe ids internos (contato, tenant) nem a referência do fato.
    expect(served).not.toContain(contactId);
    expect(served).not.toMatch(/"(contactId|tenantId|ref|provider)"/);
    expect(events.every((event) => event.data.vinculoIds.join() === 'vin_001')).toBe(true);
    expect(events.filter((event) => event.type === 'contact.invalid_number').map((event) => event.data)).toEqual([
      { reason: 'NOT_ON_WHATSAPP', phoneLast4: '0001', vinculoIds: ['vin_001'] },
      { reason: 'WRONG_PERSON', phoneLast4: '0001', vinculoIds: ['vin_001'] },
    ]);
  });
});

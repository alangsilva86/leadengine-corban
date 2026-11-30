import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from './fake-prisma';
import {
  consent,
  contacts,
  contactsUpdatedEvent,
  handoffEvent,
  margin,
  marginUpdatedEvent,
  NOW,
  PERSON_KEY_1,
  phone,
  PHONE_A,
  PHONE_B,
  PHONE_C,
  suppressedEvent,
  vinculo,
} from './fixtures';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { logger } from '../../../../config/logger';
import { listActiveConsents, pickFirstContactConsent } from '../../../outreach/consent';
import { fingerprintPhone } from '../../../outreach/phone-hash';
import { applyDueContactExpirations, expireContactChannelsIfDue, startContactExpiryWorker } from '../contact-expiry';
import { describeUnexpectedError, parseMargensEvent, processMargensEvents } from '../process-events';
import { parseVinculoMetadata } from '../provenance';
import { loadContactVinculos } from '../vinculos';

/**
 * Correções vindas das revisões da integração (uma delas com chamada real entre os dois sistemas). Dados sintéticos.
 */

type Row = Record<string, unknown>;

const DAY = 86_400_000;
const hashOf = (value: string) => fingerprintPhone(value)!.hash;

const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

const run = (events: unknown[], tenantId = 't1', now: Date = NOW) => processMargensEvents(tenantId, events, { now });

const apply = async (event: unknown, tenantId = 't1', now: Date = NOW) => {
  const { results, failures } = await run([event], tenantId, now);
  expect(failures).toEqual([]);
  return results[0]!;
};

const addContact = async (data: Row) => {
  const contact = (await state.prisma.contact!.create({ data: { tenantId: 't1', fullName: 'Contato Existente', ...data } })) as Row;
  if (contact.primaryPhone) {
    await state.prisma.contactPhone!.create({
      data: { tenantId: contact.tenantId, contactId: contact.id, phoneNumber: contact.primaryPhone, isPrimary: true },
    });
  }
  return contact;
};

/** Uma conversa do contato pelo telefone informado (ticket com o número + uma mensagem). */
const addConversation = (db: FakeDb, contactId: string, phoneNumber: string) => {
  const ticketId = `ticket-${db.tickets.length + 1}`;
  db.tickets.push({ id: ticketId, tenantId: 't1', contactId, metadata: { contactPhone: phoneNumber } });
  db.messages.push({ id: `msg-${db.messages.length + 1}`, tenantId: 't1', ticketId, contactId, direction: 'INBOUND', createdAt: NOW });
};

const addSuppressionRow = (db: FakeDb, phoneNumber: string, reason: string, source: string | null, extra: Row = {}) =>
  db.suppressions.push({
    id: `sup-${db.suppressions.length + 1}`,
    tenantId: 't1',
    phoneHash: hashOf(phoneNumber),
    phoneLast4: phoneNumber.slice(-4),
    reason,
    source,
    createdById: null,
    expiresAt: null,
    createdAt: new Date(NOW.getTime() - 3 * DAY),
    ...extra,
  });

const phonesOf = (db: FakeDb, contactId: unknown) => db.contactPhones.filter((row) => row.contactId === contactId).map((row) => row.phoneNumber);
const suppressionsOf = (db: FakeDb, phoneNumber: string) =>
  db.suppressions.filter((row) => row.phoneHash === hashOf(phoneNumber)).map((row) => [row.reason, row.source]);
const provenanceOf = (db: FakeDb, externalId: string, phoneNumber: string) =>
  parseVinculoMetadata(db.vinculos.find((row) => row.externalId === externalId)!.metadata).contacts?.phones.find((entry) => entry.hash === hashOf(phoneNumber));

let db: FakeDb;
/** Registros com base CONSENT (o legítimo interesse que a integração grava para cada telefone é testado à parte). */
const consentRows = () => db.consents.filter((row) => row.legalBasis !== 'LEGITIMATE_INTEREST');


beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  db = seed();
});
afterEach(() => vi.useRealTimers());

/* ================================================================================================ B */

describe('B — contato individual ilegível é descartado, nunca rejeita o evento', () => {
  it('e-mail malformado (caso real: "joao.@exemplo.com") não custa o lead: o encaminhamento entra com o que é aproveitável', async () => {
    const event = handoffEvent({
      contacts: contacts([phone(PHONE_A)], { emails: ['joao.@exemplo.com', 'pessoa.um@exemplo.com', 'sem-arroba', 42, null, ' PESSOA.UM@exemplo.com '] }),
    });

    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(db.leads).toHaveLength(1);
    expect(db.contactEmails.map((row) => row.email)).toEqual(['pessoa.um@exemplo.com']);
    expect(db.contacts[0]).toMatchObject({ primaryPhone: PHONE_A, primaryEmail: 'pessoa.um@exemplo.com' });
    // Só a contagem do que saiu fica no registro interno — nenhum e-mail ou telefone.
    const marker = db.processedEvents[0]!.payload as { discarded: Row };
    expect(marker.discarded).toEqual({ phones: 0, emails: 5, blockedPhones: 0 });
    expect(JSON.stringify(db.processedEvents)).not.toMatch(/exemplo\.com|5562991110/);
  });

  it('telefone fora de E.164, item que não é objeto e tipo desconhecido são descartados; o válido entra', async () => {
    const event = handoffEvent({
      contacts: contacts([
        phone('62 99111-0001'),
        'não é objeto',
        null,
        { e164: PHONE_C, kind: 'SATELITE' },
        { e164: '+0012345678', kind: 'MOBILE' },
        phone(PHONE_B),
      ]),
    });

    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    expect(phonesOf(db, db.contacts[0]!.id)).toEqual([PHONE_B]);
    expect(db.contacts[0]!.primaryPhone).toBe(PHONE_B);
  });

  it('`ranking` que não é inteiro perde só o ranking: o telefone continua valendo', () => {
    const parsed = parseMargensEvent(
      handoffEvent({ contacts: contacts([phone(PHONE_A, { ranking: 1.5 }), phone(PHONE_B, { ranking: 'primeiro', whatsapp: 'sim' }), phone(PHONE_C, { ranking: 3 })]) })
    );
    if (!parsed.ok || parsed.event.type !== 'vinculo.handoff') throw new Error('era para aceitar');
    expect(parsed.event.data.contacts!.phones.map((entry) => [entry.e164, entry.ranking, entry.whatsapp])).toEqual([
      [PHONE_A, undefined, true],
      [PHONE_B, undefined, undefined],
      [PHONE_C, 3, true],
    ]);
    expect(parsed.event.data.contacts!.discarded.phones).toBe(0);
  });

  it('mais de 30 telefones ou e-mails: fica com os 30 primeiros legíveis e descarta o excedente', () => {
    const manyPhones = Array.from({ length: 35 }, (_, index) => phone(`+55629911${String(20000 + index)}`));
    const manyEmails = Array.from({ length: 40 }, (_, index) => `pessoa${index}@exemplo.com`);
    const parsed = parseMargensEvent(handoffEvent({ contacts: contacts(['lixo', ...manyPhones], { emails: ['ruim@', ...manyEmails] }) }));
    if (!parsed.ok || parsed.event.type !== 'vinculo.handoff') throw new Error('era para aceitar');
    const data = parsed.event.data.contacts!;
    expect(data.phones).toHaveLength(30);
    expect(data.phones[0]!.e164).toBe('+5562991120000');
    expect(data.emails).toHaveLength(30);
    expect(data.emails[0]).toBe('pessoa0@exemplo.com');
    expect(data.discarded).toEqual({ phones: 6, emails: 11, blockedPhones: 0 });
  });

  it('vale também para vinculo.contacts_updated e para blockedPhones', async () => {
    await apply(handoffEvent());
    const event = contactsUpdatedEvent({
      contacts: contacts([phone(PHONE_A), phone('telefone')], { emails: ['a@', 'ok@exemplo.com'], blockedPhones: ['123', PHONE_C, PHONE_C, 7] }),
    });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    expect(db.contactEmails.map((row) => row.email)).toEqual(['ok@exemplo.com']);
    expect(suppressionsOf(db, PHONE_C)).toEqual([['NAO_ME_PERTURBE', 'margens:do_not_disturb']]);
    expect(db.suppressions).toHaveLength(1);
  });

  it('matrícula vazia ou ausente não rejeita (um dos portais pode não exibi-la)', async () => {
    const empty = handoffEvent({ vinculo: vinculo({ matricula: '' }) });
    expect(await apply(empty)).toEqual({ id: empty.id, status: 'applied' });
    expect(db.vinculos[0]!.matricula).toBe('');
    expect(db.leadActivities[0]!.description).toBe('Governo de Teste · matrícula não informada');

    const { matricula: _matricula, ...withoutMatricula } = vinculo({ vinculoId: 'vin_002' });
    const missing = handoffEvent({ vinculo: withoutMatricula });
    expect(await apply(missing)).toEqual({ id: missing.id, status: 'applied' });
    expect(db.vinculos[1]!.matricula).toBe('');
  });

  it('o que não é contato individual continua rejeitando: estrutura quebrada é INVALID_PAYLOAD', () => {
    for (const broken of [
      handoffEvent({ contacts: { ...contacts(), phones: 'nenhum' } }),
      handoffEvent({ contacts: { ...contacts(), emails: null } }),
      handoffEvent({ contacts: contacts([phone(PHONE_A)], { enrichedAt: 'ontem' }) }),
      handoffEvent({ contacts: contacts([phone(PHONE_A)], { source: '' }) }),
      handoffEvent({ vinculo: vinculo({ nameSeen: '' }) }),
      handoffEvent({ vinculo: vinculo({ matricula: 123 }) }),
    ]) {
      expect(parseMargensEvent(broken)).toMatchObject({ ok: false, result: { status: 'rejected', code: 'INVALID_PAYLOAD' } });
    }
  });
});

/* ================================================================================================ C */

describe('C — releitura sem margem', () => {
  it('margin_updated mais novo com margins: [] esvazia as margens vigentes e atualiza a situação', async () => {
    await apply(handoffEvent());
    db.vinculos[0]!.refreshRequestedAt = new Date(NOW.getTime() - 60_000);
    expect(db.margins).toHaveLength(1);

    const event = marginUpdatedEvent({ margins: [], observedAt: '2026-11-24T13:30:00.000Z', situation: 'EXONERADO' });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(db.margins).toEqual([]);
    expect(db.vinculos[0]).toMatchObject({ situation: 'EXONERADO', observedAt: new Date('2026-11-24T13:30:00.000Z'), refreshRequestedAt: null });
    expect(db.processedEvents.at(-1)!.payload).toMatchObject({ marginsReplaced: true, margins: 0 });

    // A tela recebe o vínculo sem margem nenhuma (o cartão mostra "Nenhuma margem lida").
    const view = await loadContactVinculos('t1', db.contacts[0]!.id as string, NOW);
    expect(view!.items[0]).toMatchObject({ situation: 'EXONERADO', margins: [], observedAt: '2026-11-24T13:30:00.000Z' });
  });

  it('continua protegido contra evento fora de ordem: leitura igual ou mais antiga com margins: [] não apaga nada', async () => {
    await apply(handoffEvent());
    for (const observedAt of ['2026-11-24T12:00:00.000Z', '2026-11-20T12:00:00.000Z']) {
      const event = marginUpdatedEvent({ margins: [], observedAt, situation: 'EXONERADO' });
      expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    }
    expect(db.margins).toHaveLength(1);
    expect(db.vinculos[0]).toMatchObject({ situation: 'ATIVO', observedAt: new Date('2026-11-24T12:00:00.000Z') });
    expect(db.processedEvents.at(-1)!.payload).toMatchObject({ marginsReplaced: false, margins: null });
  });

  it('depois de esvaziada, uma leitura mais nova com margem volta a preencher', async () => {
    await apply(handoffEvent());
    await apply(marginUpdatedEvent({ margins: [], observedAt: '2026-11-24T13:30:00.000Z' }));
    await apply(marginUpdatedEvent({ margins: [margin({ availableCents: 42_000, observedAt: '2026-11-24T13:45:00.000Z' })], observedAt: '2026-11-24T13:45:00.000Z' }));
    expect(db.margins.map((row) => [row.product, row.availableCents])).toEqual([['PAYROLL_LOAN', 42_000]]);
    // Sem `situation` na leitura nova, a situação conhecida continua.
    expect(db.vinculos[0]!.situation).toBe('ATIVO');
  });

  it('reencaminhamento com leitura mais nova e sem margem também esvazia; com leitura mais antiga, não', async () => {
    await apply(handoffEvent());
    const older = handoffEvent({ vinculo: vinculo({ margins: [], observedAt: '2026-11-23T12:00:00.000Z', situation: 'EXONERADO' }) });
    expect(await apply(older)).toEqual({ id: older.id, status: 'applied' });
    expect(db.margins).toHaveLength(1);
    expect(db.vinculos[0]!.situation).toBe('ATIVO');

    const newer = handoffEvent({ vinculo: vinculo({ margins: [], observedAt: '2026-11-24T13:00:00.000Z', situation: 'EXONERADO' }) });
    expect(await apply(newer)).toEqual({ id: newer.id, status: 'applied' });
    expect(db.margins).toEqual([]);
    expect(db.vinculos[0]).toMatchObject({ situation: 'EXONERADO', observedAt: new Date('2026-11-24T13:00:00.000Z') });
    expect(db.vinculos).toHaveLength(1);
    expect(db.leads).toHaveLength(1);
  });
});

/* ================================================================================================ D */

describe('D — Não Me Perturbe tardio e conjunto completo de contatos', () => {
  it('blockedPhones no encaminhamento: cada número vira supressão NAO_ME_PERTURBE e não entra no contato', async () => {
    const event = handoffEvent({ contacts: contacts([phone(PHONE_A)], { blockedPhones: [PHONE_B, PHONE_C] }) });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(phonesOf(db, db.contacts[0]!.id)).toEqual([PHONE_A]);
    expect(suppressionsOf(db, PHONE_B)).toEqual([['NAO_ME_PERTURBE', 'margens:do_not_disturb']]);
    expect(suppressionsOf(db, PHONE_C)).toEqual([['NAO_ME_PERTURBE', 'margens:do_not_disturb']]);
    expect(suppressionsOf(db, PHONE_A)).toEqual([]);
    expect(db.outreachEvents.filter((row) => row.type === 'SUPPRESSION_ADDED')).toHaveLength(2);
    // Reenvio (outro evento, mesmo conjunto) não duplica a supressão.
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { blockedPhones: [PHONE_B, PHONE_C] }) }));
    expect(db.suppressions).toHaveLength(2);
  });

  it('a marca aparece DEPOIS: o telefone que já era do contato é suprimido e, sem conversa, sai do contato', async () => {
    await apply(handoffEvent());
    const contact = db.contacts[0]!;
    expect(contact.primaryPhone).toBe(PHONE_A);

    const event = contactsUpdatedEvent({ contacts: contacts([phone(PHONE_B)], { blockedPhones: [PHONE_A] }) });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(suppressionsOf(db, PHONE_A)).toEqual([['NAO_ME_PERTURBE', 'margens:do_not_disturb']]);
    expect(phonesOf(db, contact.id)).toEqual([PHONE_B]);
    expect(contact.primaryPhone).toBe(PHONE_B);
    expect(provenanceOf(db, 'vin_001', PHONE_A)).toMatchObject({ status: 'REMOVED_NOT_IN_SET', origin: 'margens' });
  });

  it('telefone bloqueado que já teve conversa fica no contato (para responder), mas suprimido para contato ativo', async () => {
    await apply(handoffEvent());
    const contact = db.contacts[0]!;
    addConversation(db, contact.id as string, PHONE_A);

    await apply(contactsUpdatedEvent({ contacts: contacts([phone(PHONE_B)], { blockedPhones: [PHONE_A] }) }));

    expect(phonesOf(db, contact.id)).toEqual([PHONE_A, PHONE_B]);
    expect(contact.primaryPhone).toBe(PHONE_A);
    expect(suppressionsOf(db, PHONE_A)).toEqual([['NAO_ME_PERTURBE', 'margens:do_not_disturb']]);
    expect(provenanceOf(db, 'vin_001', PHONE_A)).toMatchObject({ status: 'KEPT_CONVERSATION', origin: 'crm' });
  });

  it('telefone que volta marcado doNotDisturb: true também é suprimido (e removido se a integração o tinha posto)', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) }));
    const contact = db.contacts[0]!;

    await apply(contactsUpdatedEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { doNotDisturb: true })]) }));

    expect(phonesOf(db, contact.id)).toEqual([PHONE_A]);
    expect(suppressionsOf(db, PHONE_B)).toEqual([['NAO_ME_PERTURBE', 'margens:do_not_disturb']]);
  });

  it('conjunto completo: o que veio do Margens, não está mais no conjunto e nunca teve conversa é removido', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })], { emails: ['velho@exemplo.com'] }) }));
    const contact = db.contacts[0]!;
    expect(phonesOf(db, contact.id)).toEqual([PHONE_A, PHONE_B]);

    const event = contactsUpdatedEvent({ contacts: contacts([phone(PHONE_B), phone(PHONE_C, { ranking: 2 })], { emails: ['novo@exemplo.com'] }) });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(phonesOf(db, contact.id)).toEqual([PHONE_B, PHONE_C]);
    // O principal (A) saiu: assume o preferido entre os que vieram.
    expect(contact.primaryPhone).toBe(PHONE_B);
    expect(db.contactEmails.map((row) => row.email)).toEqual(['novo@exemplo.com']);
    expect(contact.primaryEmail).toBe('novo@exemplo.com');
    expect(db.processedEvents.at(-1)!.payload).toMatchObject({ phonesAdded: 1, phonesRemoved: 1, emailsRemoved: 1 });
  });

  it('nunca remove telefone posto pelo CRM/WhatsApp, nem telefone com conversa, nem o que outro vínculo vigente fornece', async () => {
    // Contato que já existia com um telefone do CRM; o Margens o encontra pelo telefone e acrescenta outro.
    const existing = await addContact({ primaryPhone: PHONE_C });
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_C), phone(PHONE_A, { ranking: 2 })]) }));
    expect(db.contacts).toHaveLength(1);
    // Segundo vínculo da mesma pessoa fornecendo o telefone B.
    await apply(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', matricula: '000999' }), contacts: contacts([phone(PHONE_B)]) }));
    addConversation(db, existing.id as string, PHONE_A);

    // O primeiro vínculo passa a mandar um conjunto vazio.
    await apply(contactsUpdatedEvent({ contacts: contacts([]) }));

    // C é do CRM, A tem conversa, B vem do outro vínculo: os três ficam.
    expect(phonesOf(db, existing.id).sort()).toEqual([PHONE_A, PHONE_B, PHONE_C].sort());
    expect(existing.primaryPhone).toBe(PHONE_C);
  });

  it('encaminhamento sem contato (contacts: null) não mexe nos telefones do contato', async () => {
    await apply(handoffEvent());
    await apply(handoffEvent({ contacts: null }));
    expect(phonesOf(db, db.contacts[0]!.id)).toEqual([PHONE_A]);
    expect(db.suppressions).toEqual([]);
  });
});

/* ================================================================================================ E */

describe('E — pedido de saída anterior ao encaminhamento volta ao Margens', () => {
  it('telefone já suprimido por pedido do titular no LeadEngine: o encaminhamento entra e sai contact.opted_out para o vínculo', async () => {
    addSuppressionRow(db, PHONE_A, 'OPT_OUT', 'whatsapp:sair');
    const event = handoffEvent({ consent: consent() });

    // O aceite declarado não derruba a supressão: entra sem consentimento, com o aviso.
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['CONSENT_INVALID'] });

    expect(db.leads).toHaveLength(1);
    expect(consentRows()).toEqual([]);
    expect(db.feedbackEvents).toHaveLength(1);
    expect(db.feedbackEvents[0]).toMatchObject({
      tenantId: 't1',
      type: 'contact.opted_out',
      contactId: db.contacts[0]!.id,
      ref: `handoff:${event.id as string}`,
      payload: { reason: 'OPT_OUT', vinculoIds: ['vin_001'] },
    });
    expect(db.processedEvents[0]!.payload).toMatchObject({ optOutReported: true });
    // Reentrega do mesmo evento: duplicate, sem repetir o aviso.
    expect(await apply(event)).toEqual({ id: event.id, status: 'duplicate' });
    expect(db.feedbackEvents).toHaveLength(1);
  });

  it('denúncia vira reason COMPLAINT; vale também para telefone que o contato já tinha e para telefone marcado Não Me Perturbe', async () => {
    addSuppressionRow(db, PHONE_B, 'COMPLAINT', 'api');
    const first = handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { doNotDisturb: true })]) });
    await apply(first);
    expect(db.feedbackEvents.map((row) => (row.payload as Row).reason)).toEqual(['COMPLAINT']);

    // Contato que já existe (achado pelo telefone C, do CRM) e tem o pedido registrado no telefone C.
    await addContact({ primaryPhone: PHONE_C });
    addSuppressionRow(db, PHONE_C, 'OPT_OUT', null);
    const second = handoffEvent({
      vinculo: vinculo({ vinculoId: 'vin_077', personKey: 'c'.repeat(64), matricula: '000777' }),
      contacts: contacts([phone(PHONE_C)]),
    });
    await apply(second);
    expect(db.feedbackEvents.at(-1)).toMatchObject({ type: 'contact.opted_out', payload: { reason: 'OPT_OUT', vinculoIds: ['vin_077'] } });
    expect(db.feedbackEvents).toHaveLength(2);
  });

  it('sem eco: supressão que veio do próprio Margens não é devolvida; outras listas e supressão vencida também não', async () => {
    addSuppressionRow(db, PHONE_A, 'OPT_OUT', 'margens:do_not_contact');
    addSuppressionRow(db, PHONE_A, 'NAO_ME_PERTURBE', 'import');
    addSuppressionRow(db, PHONE_A, 'MANUAL', null);
    addSuppressionRow(db, PHONE_A, 'COMPLAINT', 'api', { expiresAt: new Date(NOW.getTime() - DAY) });

    expect(await apply(handoffEvent())).toMatchObject({ status: 'applied' });

    expect(db.feedbackEvents).toEqual([]);
    expect(db.processedEvents[0]!.payload).toMatchObject({ optOutReported: false });
  });

  it('sem supressão nenhuma, nada é emitido', async () => {
    await apply(handoffEvent());
    expect(db.feedbackEvents).toEqual([]);
  });
});

/* ================================================================================================ G */

describe('G3 — óbito informado antes do encaminhamento', () => {
  it('vinculo.suppressed DECEASED para vínculo desconhecido, depois o encaminhamento: o contato nasce bloqueado e sem consentimento', async () => {
    const deceased = suppressedEvent({ reason: 'DECEASED', phones: [PHONE_A] });
    expect(await apply(deceased)).toEqual({ id: deceased.id, status: 'applied', warnings: ['UNKNOWN_VINCULO'] });
    expect(db.contacts).toEqual([]);
    const deceasedAt = db.suppressions[0]!.createdAt as Date;

    const event = handoffEvent({ consent: consent() });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['CONSENT_INVALID'] });

    expect(db.contacts).toHaveLength(1);
    expect(db.contacts[0]).toMatchObject({ isBlocked: true, deceasedAt, primaryPhone: PHONE_A });
    expect(consentRows()).toEqual([]);
    expect(db.processedEvents.at(-1)!.payload).toMatchObject({ bornDeceased: true, consent: 'invalid:CONTACT_DECEASED' });
    // A tela trata como óbito (bloqueio que não se desfaz) e a simulação é recusada pelo servidor.
    const view = await loadContactVinculos('t1', db.contacts[0]!.id as string, NOW);
    expect(view).toMatchObject({ suppressed: true, contact: { isBlocked: true, deceasedAt: deceasedAt.toISOString() } });
    // Não é pedido do titular: nada volta ao Margens por causa do óbito.
    expect(db.feedbackEvents).toEqual([]);
  });

  it('contato que JÁ existia com o mesmo telefone não é bloqueado só por isso; telefone sem óbito nasce normal', async () => {
    const existing = await addContact({ primaryPhone: PHONE_A });
    await apply(suppressedEvent({ reason: 'DECEASED', phones: [PHONE_A] }));
    await apply(handoffEvent());
    expect(db.contacts).toHaveLength(1);
    expect(existing).toMatchObject({ isBlocked: false, deceasedAt: null });

    const clean = handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_500', personKey: 'd'.repeat(64) }), contacts: contacts([phone(PHONE_B)]) });
    await apply(clean);
    expect(db.contacts[1]).toMatchObject({ isBlocked: false, deceasedAt: null, primaryPhone: PHONE_B });
  });
});

describe('G2 — erro inesperado não leva dado pessoal para o log', () => {
  it('registra só o nome e o código do erro, nunca a mensagem', async () => {
    const leaky = Object.assign(new Error(`Invalid \`prisma.contact.create()\` invocation: fullName: "Pessoa Sintética Um", primaryPhone: "${PHONE_A}"`), {
      name: 'PrismaClientValidationError',
    });
    state.prisma.failNext('contact', 'create', leaky);
    const event = handoffEvent();

    const { results, failures } = await run([event]);

    expect(results).toEqual([{ id: event.id, status: 'retry' }]);
    expect(failures).toEqual([{ index: 0, id: event.id }]);
    expect(logger.error).toHaveBeenCalledWith('integrations.margens.event.failed', {
      alert: true,
      tenantId: 't1',
      eventId: event.id,
      index: 0,
      errorName: 'PrismaClientValidationError',
      code: null,
    });
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toMatch(/Pessoa|5562991110|invocation/);
  });

  it('describeUnexpectedError: código curto de erro do banco passa; texto livre no lugar do código, não', () => {
    expect(describeUnexpectedError(Object.assign(new Error('x'), { name: 'PrismaClientKnownRequestError', code: 'P2002' }))).toEqual({
      errorName: 'PrismaClientKnownRequestError',
      code: 'P2002',
    });
    expect(describeUnexpectedError(Object.assign(new Error('x'), { code: 'telefone +5562991110001 inválido' }))).toEqual({ errorName: 'Error', code: null });
    expect(describeUnexpectedError(Object.assign(new Error('x'), { name: 'Pessoa Sintética <um@exemplo.com>' }))).toEqual({ errorName: 'Error', code: null });
    expect(describeUnexpectedError('falhou com +5562991110001')).toEqual({ errorName: 'string', code: null });
    expect(describeUnexpectedError({ code: 40001 })).toEqual({ errorName: 'object', code: '40001' });
  });
});

/* ================================================================================================ F */

describe('F — vencimento do contato aplicado pelo LeadEngine', () => {
  const EXPIRES = '2026-12-24T12:30:00.000Z';
  const AFTER = new Date('2026-12-24T12:30:00.001Z');
  const BEFORE = new Date('2026-12-24T12:29:59.000Z');

  it('depois do prazo, telefone e e-mail que vieram do Margens e nunca tiveram conversa são removidos', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })], { emails: ['pessoa@exemplo.com'], expiresAt: EXPIRES }) }));
    const contact = db.contacts[0]!;

    // Antes do prazo nada acontece.
    expect(await applyDueContactExpirations({ now: BEFORE })).toMatchObject({ vinculos: 0 });
    expect(phonesOf(db, contact.id)).toEqual([PHONE_A, PHONE_B]);

    const result = await applyDueContactExpirations({ now: AFTER });

    expect(result).toEqual({ vinculos: 1, removedPhones: 2, keptPhones: 0, removedEmails: 1, contactsWithPrimaryRemoved: [contact.id] });
    expect(phonesOf(db, contact.id)).toEqual([]);
    expect(db.contactEmails).toEqual([]);
    expect(contact).toMatchObject({ primaryPhone: null, primaryEmail: null });
    expect(db.vinculos[0]).toMatchObject({ contactsExpiredAt: AFTER });
    expect(provenanceOf(db, 'vin_001', PHONE_A)).toMatchObject({ status: 'REMOVED_EXPIRED', eventId: `expiry:${db.vinculos[0]!.id as string}` });
    // O lead e o vínculo continuam: só os dados de contato vencem.
    expect(db.leads).toHaveLength(1);
    const view = await loadContactVinculos('t1', contact.id as string, AFTER);
    expect(view!.items[0]!.contacts).toMatchObject({ expired: true, expiredAt: AFTER.toISOString() });

    // Idempotente: a rodada seguinte não acha mais nada.
    expect(await applyDueContactExpirations({ now: new Date(AFTER.getTime() + DAY) })).toMatchObject({ vinculos: 0, removedPhones: 0 });
  });

  it('telefone com conversa fica; telefone do CRM fica; o que outro vínculo ainda vigente fornece fica', async () => {
    const existing = await addContact({ primaryPhone: PHONE_C });
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_C), phone(PHONE_A, { ranking: 2 }), phone(PHONE_B, { ranking: 3 })], { expiresAt: EXPIRES }) }));
    // Outro vínculo da mesma pessoa, com prazo mais longo, fornece o B.
    await apply(
      handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', matricula: '000999' }), contacts: contacts([phone(PHONE_B)], { expiresAt: '2027-06-01T00:00:00.000Z' }) })
    );
    addConversation(db, existing.id as string, PHONE_A);

    const result = await applyDueContactExpirations({ now: AFTER });

    expect(result).toMatchObject({ vinculos: 1, removedPhones: 0, keptPhones: 1, contactsWithPrimaryRemoved: [] });
    expect(phonesOf(db, existing.id).sort()).toEqual([PHONE_A, PHONE_B, PHONE_C].sort());
    expect(provenanceOf(db, 'vin_001', PHONE_A)).toMatchObject({ status: 'KEPT_CONVERSATION', origin: 'crm' });
    // Quando o segundo vínculo também vence, o B (sem conversa) sai.
    await applyDueContactExpirations({ now: new Date('2027-06-02T00:00:00.000Z') });
    expect(phonesOf(db, existing.id).sort()).toEqual([PHONE_A, PHONE_C].sort());
  });

  it('um vínculo vencido pelo prazo deixa de "segurar" o telefone do outro vínculo mesmo antes de a rotina passar por ele', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }));
    await apply(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', matricula: '000999' }), contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }));

    const result = await applyDueContactExpirations({ now: AFTER });

    expect(result).toMatchObject({ vinculos: 2, removedPhones: 1 });
    expect(db.contactPhones).toEqual([]);
  });

  it('contato renovado pelo Margens (novo conjunto com prazo novo) não vence', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }));
    await apply(contactsUpdatedEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: '2027-03-01T00:00:00.000Z' }) }));
    expect(await applyDueContactExpirations({ now: AFTER })).toMatchObject({ vinculos: 0 });
    expect(db.contactPhones).toHaveLength(1);
  });

  it('respeita o tenant e o contato pedidos', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }));
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_B)], { expiresAt: EXPIRES }) }), 't2');

    expect(await applyDueContactExpirations({ tenantId: 't1', contactId: 'outro-contato', now: AFTER })).toMatchObject({ vinculos: 0 });
    expect(await applyDueContactExpirations({ tenantId: 't2', now: AFTER })).toMatchObject({ vinculos: 1 });
    expect(db.contactPhones.map((row) => [row.tenantId, row.phoneNumber])).toEqual([['t1', PHONE_A]]);
  });

  it('para a política de envio: diz se o telefone principal do contato saiu agora', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }));
    const contactId = db.contacts[0]!.id as string;

    expect(await expireContactChannelsIfDue({ tenantId: 't1', contactId, now: BEFORE })).toEqual({ applied: false, primaryPhoneRemoved: false });
    expect(await expireContactChannelsIfDue({ tenantId: 't1', contactId, now: AFTER })).toEqual({ applied: true, primaryPhoneRemoved: true });
    expect(await expireContactChannelsIfDue({ tenantId: 't1', contactId, now: AFTER })).toEqual({ applied: false, primaryPhoneRemoved: false });
  });

  it('falha em um vínculo não impede os demais na rotina, e o log não leva a mensagem do erro', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }));
    await apply(
      handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_300', personKey: 'e'.repeat(64) }), contacts: contacts([phone(PHONE_B)], { expiresAt: EXPIRES }) })
    );
    state.prisma.failNext('contactPhone', 'deleteMany', new Error(`falha ao apagar ${PHONE_A}`));

    const result = await applyDueContactExpirations({ now: AFTER });

    expect(result.vinculos).toBe(1);
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_A]);
    expect(logger.error).toHaveBeenCalledWith('integrations.margens.contact_expiry.failed', expect.objectContaining({ tenantId: 't1', errorName: 'Error' }));
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('5562991110');
    // Na rodada seguinte o que falhou é aplicado.
    expect(await applyDueContactExpirations({ now: AFTER })).toMatchObject({ vinculos: 1 });
    expect(db.contactPhones).toEqual([]);
  });

  it('rotina periódica: roda a cada intervalo, sem sobrepor rodadas, e para quando pedem', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(AFTER);
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A)], { expiresAt: EXPIRES }) }), 't1', NOW);

    const stop = startContactExpiryWorker(60_000);
    expect(db.contactPhones).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(db.contactPhones).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith('integrations.margens.contact_expiry.applied', { vinculos: 1, removedPhones: 1, keptPhones: 0, removedEmails: 0 });

    stop();
    await apply(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_400', personKey: 'f'.repeat(64) }), contacts: contacts([phone(PHONE_B)], { expiresAt: EXPIRES }) }), 't1', NOW);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_B]);
  });
});

/* ================================================================================================ A */

describe('A — o aceite vale para o telefone, não para o contato', () => {
  it('o consentimento declarado no encaminhamento guarda o telefone para o qual foi dado (hash da supressão + final)', async () => {
    const event = handoffEvent({ consent: consent() });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    expect(consentRows()).toHaveLength(1);
    expect(consentRows()[0]).toMatchObject({ phoneHash: hashOf(PHONE_A), phoneLast4: '0001', legalBasis: 'CONSENT', sourceType: 'DIRECT' });
    // Reenvio do mesmo aceite não empilha registros.
    await apply(handoffEvent({ consent: consent() }));
    expect(consentRows()).toHaveLength(1);
  });

  it('cenário da revisão: vence o contato do vínculo 1 (telefone A, com aceite), o telefone B do vínculo 2 vira principal — e o aceite NÃO libera B', async () => {
    await apply(handoffEvent({ consent: consent(), contacts: contacts([phone(PHONE_A)]) }));
    await apply(
      handoffEvent({
        vinculo: vinculo({ vinculoId: 'vin_002', matricula: '000999', personKey: PERSON_KEY_1 }),
        contacts: contacts([phone(PHONE_B)], { expiresAt: '2027-06-01T00:00:00.000Z' }),
      })
    );
    const contact = db.contacts[0]!;
    expect(db.contacts).toHaveLength(1);
    expect(contact.primaryPhone).toBe(PHONE_A);
    const before = pickFirstContactConsent(await listActiveConsents('t1', contact.id as string), contact.primaryPhone as string);
    expect(before.consent).toMatchObject({ phoneLast4: '0001' });

    // O contato do vínculo 1 vence na origem.
    await apply(contactsUpdatedEvent({ contacts: null }));

    expect(contact.primaryPhone).toBe(PHONE_B);
    const after = pickFirstContactConsent(await listActiveConsents('t1', contact.id as string), contact.primaryPhone as string);
    expect(after.consent).toBeNull();
    // O aceite continua existindo (não foi revogado), mas vale para o telefone A.
    expect(after.otherPhone).toMatchObject({ phoneHash: hashOf(PHONE_A), revokedAt: null });
  });
});

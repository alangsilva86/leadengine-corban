import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from './fake-prisma';
import { consent, contacts, contactsUpdatedEvent, handoffEvent, NOW, phone, PHONE_A, PHONE_B, PHONE_C, suppressedEvent, vinculo } from './fixtures';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { MARGENS_LEGITIMATE_INTEREST_VERSION } from '../../../outreach/consent';
import { fingerprintPhone } from '../../../outreach/phone-hash';
import { processMargensEvents } from '../process-events';

type Row = Record<string, unknown>;

const REFERENCE = 'Parecer jurídico 2026/11 — abordagem de leads do Margens';
const hashOf = (value: string) => fingerprintPhone(value)!.hash;

let db: FakeDb;

const seed = (outreach: Row = {}) => {
  db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: { outreach } });
  state.db = db;
  state.prisma = createFakePrisma(db);
};

const apply = async (event: unknown) => {
  const { results, failures } = await processMargensEvents('t1', [event], { now: NOW });
  expect(failures).toEqual([]);
  return results[0]!;
};

const legitimate = () => db.consents.filter((row) => row.legalBasis === 'LEGITIMATE_INTEREST');
const consentBasis = () => db.consents.filter((row) => row.legalBasis === 'CONSENT');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  seed();
});
afterEach(() => vi.useRealTimers());

describe('registro de legítimo interesse na ingestão do Margens', () => {
  it('vinculo.handoff: um registro por telefone enviável (sem CONSENT), preso ao telefone, com a proveniência sem dado pessoal', async () => {
    const event = handoffEvent({
      contacts: contacts([
        phone(PHONE_A, { ranking: 1 }),
        phone(PHONE_B, { ranking: 2 }),
        // Sem WhatsApp, segundo a fonte: não é enviável.
        phone(PHONE_C, { kind: 'LANDLINE', whatsapp: false, ranking: 3 }),
      ]),
    });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    const contactId = db.contacts[0]!.id;
    expect(consentBasis()).toEqual([]);
    expect(legitimate().map((row) => row.phoneHash)).toEqual([hashOf(PHONE_A), hashOf(PHONE_B)]);
    const [first] = legitimate();
    expect(first).toMatchObject({
      tenantId: 't1',
      contactId,
      legalBasis: 'LEGITIMATE_INTEREST',
      sourceType: 'PARTNER',
      consentVersion: MARGENS_LEGITIMATE_INTEREST_VERSION,
      recordedById: null,
      evidenceUrl: null,
      revokedAt: null,
      phoneLast4: '0001',
    });
    // collectedAt = data da leitura da margem.
    expect((first!.collectedAt as Date).toISOString()).toBe('2026-11-24T12:00:00.000Z');
    expect(first!.source).toBe(
      `Margens (legítimo interesse) · vínculo vin_001 · convênio Governo de Teste [conv_go] · margem lida em 24/11/2026 · contato: Fonte Cadastral Teste em 24/11/2026 · evento ${event.id}`
    );
    // Configuração desligada: sem referência de parecer vigente.
    expect(first!.consentText).toMatch(/legítimo interesse \(LGPD, art\. 7º, IX\)/);
    expect(first!.consentText).toMatch(/Sem referência de parecer jurídico vigente/);
    // Nada de nome, CPF, matrícula, telefone ou e-mail no texto.
    const text = JSON.stringify(legitimate().map((row) => [row.source, row.consentText]));
    for (const personal of ['Pessoa Sintética', '111.222', '000123', '5562991110', 'Secretaria de Teste', 'Unidade Teste']) {
      expect(text).not.toContain(personal);
    }
    expect(db.processedEvents[0]!.payload).toMatchObject({ legitimateInterest: { created: 2, alreadyRecorded: 0, phonesSkipped: 1 } });
  });

  it('com a configuração ligada, o texto traz a referência do parecer vigente', async () => {
    seed({ legalBasis: { legitimateInterest: { enabled: true, reference: REFERENCE } } });
    await apply(handoffEvent());
    expect(legitimate()).toHaveLength(1);
    expect(legitimate()[0]!.consentText).toContain(`Referência do parecer jurídico vigente no tenant: ${REFERENCE}.`);
  });

  it('é idempotente: reencaminhamento não duplica; contacts_updated só acrescenta o telefone novo', async () => {
    await apply(handoffEvent());
    await apply(handoffEvent());
    expect(legitimate()).toHaveLength(1);

    const update = contactsUpdatedEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) });
    expect(await apply(update)).toEqual({ id: update.id, status: 'applied' });
    expect(legitimate().map((row) => row.phoneHash)).toEqual([hashOf(PHONE_A), hashOf(PHONE_B)]);
    expect(db.processedEvents.at(-1)!.payload).toMatchObject({ legitimateInterest: { created: 1, alreadyRecorded: 1 } });

    await apply(contactsUpdatedEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) }));
    expect(legitimate()).toHaveLength(2);
  });

  it('nunca cria CONSENT por este caminho; a declaração do operador continua sendo o único caminho para CONSENT', async () => {
    await apply(handoffEvent());
    await apply(contactsUpdatedEvent({ contacts: contacts([phone(PHONE_B)]) }));
    expect(consentBasis()).toEqual([]);

    seed();
    await apply(handoffEvent({ consent: consent() }));
    expect(consentBasis()).toHaveLength(1);
    expect(consentBasis()[0]).toMatchObject({ sourceType: 'DIRECT', phoneHash: hashOf(PHONE_A) });
    // O legítimo interesse documenta a origem do mesmo telefone, à parte.
    expect(legitimate()).toEqual([expect.objectContaining({ phoneHash: hashOf(PHONE_A), sourceType: 'PARTNER' })]);
  });

  it('telefone suprimido, Não Me Perturbe ou de outro contato não ganha registro', async () => {
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hashOf(PHONE_B), phoneLast4: '0002', reason: 'NAO_ME_PERTURBE', createdAt: NOW, expiresAt: null });
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 }), phone(PHONE_C, { doNotDisturb: true })]) }));
    expect(legitimate().map((row) => row.phoneHash)).toEqual([hashOf(PHONE_A)]);
  });

  it('pedido de saída do titular (DO_NOT_CONTACT) revoga o legítimo interesse; encaminhamento depois não recria', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) }));
    expect(legitimate()).toHaveLength(2);
    await apply(suppressedEvent({ phones: [PHONE_A] }));
    expect(legitimate().every((row) => row.revokedAt instanceof Date)).toBe(true);

    // Reencaminhado com um telefone novo: o vínculo está suprimido e o titular já pediu para sair.
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_C)]) }));
    expect(legitimate().filter((row) => row.revokedAt === null)).toEqual([]);
  });

  it('óbito revoga e bloqueia; contato com pedido de saída anterior não ganha registro novo', async () => {
    await apply(handoffEvent());
    await apply(suppressedEvent({ reason: 'DECEASED' }));
    expect(legitimate()[0]!.revokedAt).toEqual(NOW);

    // Opt-out recebido pelo WhatsApp num contato que ainda não tinha registro: o encaminhamento não cria.
    seed();
    const contact = (await state.prisma.contact!.create({ data: { tenantId: 't1', fullName: 'Contato Existente', primaryPhone: PHONE_B } })) as Row;
    await state.prisma.contactPhone!.create({ data: { tenantId: 't1', contactId: contact.id, phoneNumber: PHONE_B, isPrimary: true } });
    db.outreachEvents.push({ id: 'ev-1', tenantId: 't1', contactId: contact.id, type: 'OPT_OUT_RECEIVED', code: 'EXACT', details: {}, createdAt: NOW });
    await apply(handoffEvent({ vinculo: vinculo({ personKey: undefined }), contacts: contacts([phone(PHONE_B), phone(PHONE_A, { ranking: 2 })]) }));
    expect(db.contacts).toHaveLength(1);
    expect(legitimate()).toEqual([]);
    expect(db.processedEvents.at(-1)!.payload).toMatchObject({ legitimateInterest: 'skipped:CONTACT_OPTED_OUT' });
  });
});

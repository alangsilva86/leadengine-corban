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
  PERSON_KEY_2,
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

import { fingerprintPhone } from '../../../outreach/phone-hash';
import { parseMargensEvent, processedEventKey, processMargensEvents } from '../process-events';
import { parseVinculoMetadata } from '../provenance';

type Row = Record<string, unknown>;

const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

const run = (events: unknown[], tenantId = 't1') => processMargensEvents(tenantId, events, { now: NOW });

const apply = async (event: unknown, tenantId = 't1') => {
  const { results, failures } = await run([event], tenantId);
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

const suppressionHash = (value: string) => fingerprintPhone(value)!.hash;

let db: FakeDb;
/** Registros com base CONSENT (o legítimo interesse que a integração grava para cada telefone é testado à parte). */
const consentRows = () => db.consents.filter((row) => row.legalBasis !== 'LEGITIMATE_INTEREST');


beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  db = seed();
});
afterEach(() => vi.useRealTimers());

describe('validação e resposta por evento', () => {
  it('devolve um resultado por evento na mesma ordem; evento ruim não derruba os outros', async () => {
    const good = handoffEvent();
    const badPayload = handoffEvent({ vinculo: vinculo({ margins: [margin({ totalCents: 10.5 })] }) });
    const otherVersion = handoffEvent({}, { version: 2 });
    const unknownVinculo = marginUpdatedEvent({ vinculoId: 'vin_desconhecido' });
    const unknownType = { ...handoffEvent(), type: 'vinculo.inventado' };
    const badPhone = handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_009' }), contacts: contacts([phone('62 99111-0001')]) });
    const update = marginUpdatedEvent();

    const { results, failures } = await run([good, badPayload, otherVersion, unknownVinculo, unknownType, badPhone, { semId: true }, update]);

    expect(failures).toEqual([]);
    expect(results).toEqual([
      { id: good.id, status: 'applied' },
      { id: badPayload.id, status: 'rejected', code: 'INVALID_PAYLOAD' },
      { id: otherVersion.id, status: 'rejected', code: 'UNSUPPORTED_VERSION' },
      { id: unknownVinculo.id, status: 'rejected', code: 'UNKNOWN_VINCULO' },
      { id: unknownType.id, status: 'rejected', code: 'INVALID_PAYLOAD' },
      // Telefone ilegível dentro de `contacts` é descartado: o encaminhamento entra (sem esse telefone), não é rejeitado.
      { id: badPhone.id, status: 'applied' },
      { id: '', status: 'rejected', code: 'INVALID_PAYLOAD' },
      { id: update.id, status: 'applied' },
    ]);
    // Só os aplicados deixam marcador de idempotência e dados.
    expect(db.processedEvents.map((row) => row.id)).toEqual([
      processedEventKey('t1', good.id as string),
      processedEventKey('t1', badPhone.id as string),
      processedEventKey('t1', update.id as string),
    ]);
    expect(db.vinculos.map((row) => row.externalId)).toEqual(['vin_001', 'vin_009']);
    // Mesma pessoa (personKey), outro vínculo: o contato é o mesmo e o telefone ruim não foi gravado.
    expect(db.contacts).toHaveLength(1);
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_A]);
  });

  it('margem em centavos inteiros: valor fracionário, produto repetido e CPF sem máscara são INVALID_PAYLOAD', () => {
    const reject = (event: unknown) => parseMargensEvent(event);
    expect(reject(handoffEvent({ vinculo: vinculo({ margins: [margin({ availableCents: 1000.01 })] }) }))).toMatchObject({ ok: false, result: { code: 'INVALID_PAYLOAD' } });
    expect(reject(handoffEvent({ vinculo: vinculo({ margins: [margin(), margin()] }) }))).toMatchObject({ ok: false, result: { code: 'INVALID_PAYLOAD' } });
    expect(reject(handoffEvent({ vinculo: vinculo({ cpfMasked: '111.222.333-44' }) }))).toMatchObject({ ok: false, result: { code: 'INVALID_PAYLOAD' } });
    expect(reject(handoffEvent({ vinculo: vinculo({ margins: [margin({ totalCents: null, reservedCents: undefined })] }) }))).toMatchObject({ ok: true });
    expect(reject(handoffEvent({}, { id: 'nao-e-uuid' }))).toMatchObject({ ok: false, result: { id: 'nao-e-uuid', code: 'INVALID_PAYLOAD' } });
  });

  it('erro inesperado desfaz só aquele evento e vira `retry` só para ele (não "rejected"): os demais ficam aplicados', async () => {
    const first = handoffEvent();
    const failing = handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', personKey: PERSON_KEY_2, matricula: '000999' }), contacts: contacts([phone(PHONE_B)]) });
    const third = marginUpdatedEvent();
    await run([first]);
    // A falha acontece no meio do segundo evento, depois de o contato já ter sido criado na transação.
    state.prisma.failNext('lead', 'create', new Error('banco indisponível'));

    const { results, failures } = await run([first, failing, third]);

    expect(results).toEqual([{ id: first.id, status: 'duplicate' }, { id: failing.id, status: 'retry' }, { id: third.id, status: 'applied' }]);
    expect(failures).toEqual([{ index: 1, id: failing.id }]);
    // Nada do evento com falha ficou: nem contato, nem telefone, nem vínculo, nem marcador.
    expect(db.contacts).toHaveLength(1);
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_A]);
    expect(db.vinculos.map((row) => row.externalId)).toEqual(['vin_001']);
    expect(db.processedEvents.some((row) => row.id === processedEventKey('t1', failing.id as string))).toBe(false);
    // O emissor reenvia SÓ o evento em `retry`: agora ele é aplicado.
    const retry = await run([failing]);
    expect(retry.failures).toEqual([]);
    expect(retry.results).toEqual([{ id: failing.id, status: 'applied' }]);
    expect(db.vinculos).toHaveLength(2);
    // Reenviar o lote inteiro também é seguro: tudo volta como duplicado.
    expect((await run([first, failing, third])).results.map((result) => result.status)).toEqual(['duplicate', 'duplicate', 'duplicate']);
  });

  it('um `retry` nunca segura os demais: vários eventos com erro inesperado no mesmo lote, cada um com o seu resultado', async () => {
    const a = handoffEvent();
    const b = handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', personKey: PERSON_KEY_2, matricula: '000999' }), contacts: contacts([phone(PHONE_B)]) });
    const bad = marginUpdatedEvent({ vinculoId: 'vin_desconhecido' });
    state.prisma.failNext('lead', 'create', new Error('timeout'));

    const { results } = await run([a, bad, b]);

    // `a` falhou (retry), `bad` é rejeição final e `b` foi aplicado: o lote não vira erro.
    expect(results).toEqual([
      { id: a.id, status: 'retry' },
      { id: bad.id, status: 'rejected', code: 'UNKNOWN_VINCULO' },
      { id: b.id, status: 'applied' },
    ]);
    expect(db.vinculos.map((row) => row.externalId)).toEqual(['vin_002']);
  });
});

describe('vinculo.handoff', () => {
  it('cria contato, telefones, vínculo, margens e lead (PARTNER, etapa novo) sem gravar CPF', async () => {
    const event = handoffEvent({
      contacts: contacts([phone(PHONE_B, { kind: 'LANDLINE', whatsapp: false, ranking: 1 }), phone(PHONE_A, { ranking: 2 })], {
        emails: ['Pessoa.Um@Exemplo.com'],
      }),
      approach: { status: 'CONTACTED', attempts: 2, lastChannel: 'CALL' },
      vinculo: vinculo({ margins: [margin(), margin({ product: 'CREDIT_CARD', totalCents: null, reservedCents: undefined, availableCents: 0, availability: 'ZERO' })] }),
    });

    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(db.contacts).toHaveLength(1);
    const contact = db.contacts[0]!;
    expect(contact).toMatchObject({
      tenantId: 't1',
      fullName: 'Pessoa Sintética Um',
      // WhatsApp/celular vence o ranking do fixo na escolha do principal.
      primaryPhone: PHONE_A,
      primaryEmail: 'pessoa.um@exemplo.com',
      document: null,
      source: 'API',
    });
    expect(db.contactPhones.map((row) => [row.phoneNumber, row.type, row.isPrimary])).toEqual([
      [PHONE_B, 'OTHER', false],
      [PHONE_A, 'MOBILE', true],
    ]);

    expect(db.vinculos).toHaveLength(1);
    const stored = db.vinculos[0]!;
    expect(stored).toMatchObject({
      tenantId: 't1',
      contactId: contact.id,
      source: 'margens',
      externalId: 'vin_001',
      convenioId: 'conv_go',
      convenioName: 'Governo de Teste',
      orgSeen: 'Secretaria de Teste',
      matricula: '000123',
      nameSeen: 'Pessoa Sintética Um',
      cpfMasked: '•••.111.222-••',
      personKey: PERSON_KEY_1,
      bondType: 'EFETIVO',
      situation: 'ATIVO',
      lotacao: 'Unidade Teste',
      contactsSource: 'Fonte Cadastral Teste',
      suppressedAt: null,
    });
    expect((stored.admissionDate as Date).toISOString()).toBe('2010-03-01T00:00:00.000Z');
    expect((stored.observedAt as Date).toISOString()).toBe('2026-11-24T12:00:00.000Z');
    expect((stored.handedOffAt as Date).toISOString()).toBe('2026-11-24T13:30:00.000Z');
    expect((stored.contactsExpiresAt as Date).toISOString()).toBe('2026-12-24T12:30:00.000Z');
    expect(parseVinculoMetadata(stored.metadata).handoff).toMatchObject({
      requestedBy: { id: 'mg-user-1', displayName: 'Operadora Teste' },
      approach: { status: 'CONTACTED', attempts: 2, lastChannel: 'CALL' },
      matchedBy: 'created',
    });

    expect(db.margins.map((row) => [row.product, row.totalCents, row.reservedCents, row.availableCents, row.availability])).toEqual([
      ['PAYROLL_LOAN', 150_000, 50_000, 100_000, 'AVAILABLE'],
      ['CREDIT_CARD', null, null, 0, 'ZERO'],
    ]);
    expect(db.margins.every((row) => row.vinculoId === stored.id && row.tenantId === 't1')).toBe(true);

    expect(db.leads).toHaveLength(1);
    expect(db.leads[0]).toMatchObject({ tenantId: 't1', contactId: contact.id, source: 'PARTNER', stage: 'novo', status: 'NEW' });
    expect(db.leadActivities.map((row) => row.type)).toEqual(['CREATED']);
    // Sem declaração explícita, nenhum consentimento.
    expect(consentRows()).toEqual([]);
    // Do CPF só a máscara, e só no vínculo: nenhum outro campo tem os dígitos.
    expect(db.contacts.every((row) => row.document === null)).toBe(true);
    expect(JSON.stringify({ ...db, vinculos: db.vinculos.map(({ cpfMasked: _mask, ...rest }) => rest) })).not.toMatch(/111\.?222/);
  });

  it('reenvio do mesmo vínculo (outro evento) atualiza os dados e não duplica; lead existente mantém a etapa', async () => {
    await apply(handoffEvent());
    db.leads[0]!.stage = 'proposta';
    db.leads[0]!.status = 'PROPOSAL';

    const again = handoffEvent(
      {
        vinculo: vinculo({
          situation: 'AFASTADO',
          lotacao: 'Nova Unidade',
          observedAt: '2026-11-24T13:10:00.000Z',
          margins: [margin({ availableCents: 42_000, observedAt: '2026-11-24T13:10:00.000Z' })],
        }),
        contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]),
      },
      { occurredAt: '2026-11-24T13:45:00.000Z' }
    );
    expect(await apply(again)).toEqual({ id: again.id, status: 'applied' });

    expect(db.contacts).toHaveLength(1);
    expect(db.vinculos).toHaveLength(1);
    expect(db.leads).toHaveLength(1);
    expect(db.leads[0]).toMatchObject({ stage: 'proposta', status: 'PROPOSAL' });
    expect(db.vinculos[0]).toMatchObject({ situation: 'AFASTADO', lotacao: 'Nova Unidade' });
    expect((db.vinculos[0]!.handedOffAt as Date).toISOString()).toBe('2026-11-24T13:45:00.000Z');
    expect(db.margins.map((row) => row.availableCents)).toEqual([42_000]);
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_A, PHONE_B]);
    // O principal existente não é trocado.
    expect(db.contacts[0]!.primaryPhone).toBe(PHONE_A);
    expect(db.leadActivities.map((row) => row.type)).toEqual(['CREATED']);
  });

  it('leitura mais antiga que a gravada (fora de ordem) não regride margem nem situação', async () => {
    await apply(handoffEvent());
    await apply(marginUpdatedEvent({ situation: 'AFASTADO' }));
    const stale = handoffEvent({ vinculo: vinculo({ situation: 'ATIVO' }) });
    await apply(stale);
    expect(db.margins.map((row) => row.availableCents)).toEqual([80_000]);
    expect(db.vinculos[0]).toMatchObject({ situation: 'AFASTADO' });
    expect((db.vinculos[0]!.observedAt as Date).toISOString()).toBe('2026-11-24T13:00:00.000Z');
  });

  it('encaminhamento sem contato (contacts: null) cria o lead só para atendimento receptivo', async () => {
    const event = handoffEvent({ contacts: null });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    expect(db.contacts[0]).toMatchObject({ primaryPhone: null, fullName: 'Pessoa Sintética Um' });
    expect(db.contactPhones).toEqual([]);
    expect(db.leads).toHaveLength(1);
    expect(db.vinculos[0]).toMatchObject({ contactsSource: null, contactsEnrichedAt: null, contactsExpiredAt: null });
  });

  it('a anotação do operador vai para as notas do lead (uma vez), sem CPF, telefone ou e-mail', async () => {
    const note = 'Prefere contato à tarde. CPF 111.222.333-44, tel (62) 99111-0001, e-mail pessoa@exemplo.com';
    const event = handoffEvent({ note });
    await apply(event);
    const expected = '[Margens · Operadora Teste · 24/11/2026] Prefere contato à tarde. CPF [removido], tel [removido], e-mail [removido]';
    expect(db.leads[0]!.notes).toBe(expected);
    expect(db.leadActivities.map((row) => row.type)).toEqual(['CREATED', 'NOTE_ADDED']);
    // As notas de contato (campo editado pelo usuário) não são tocadas.
    expect(db.contacts[0]!.notes).toBeNull();

    db.leads[0]!.notes = `Nota do atendente\n${expected}`;
    await apply(handoffEvent({ note }));
    expect(db.leads[0]!.notes).toBe(`Nota do atendente\n${expected}`);
    await apply(handoffEvent({ note: 'Outra anotação' }, { occurredAt: '2026-11-25T09:00:00.000Z' }));
    expect(db.leads[0]!.notes).toBe(`Nota do atendente\n${expected}\n[Margens · Operadora Teste · 25/11/2026] Outra anotação`);
  });
});

describe('ordem para achar o contato', () => {
  it('1º o vínculo já conhecido, mesmo que os telefones e a personKey apontem para outros contatos', async () => {
    await apply(handoffEvent());
    const original = db.contacts[0]!;
    const byPhone = await addContact({ primaryPhone: PHONE_B });
    const otherPerson = await addContact({ fullName: 'Outra Pessoa' });
    await state.prisma.contactVinculo!.create({
      data: { tenantId: 't1', contactId: otherPerson.id, externalId: 'vin_outra', personKey: PERSON_KEY_2, convenioId: 'c', convenioName: 'C', orgSeen: 'O', matricula: '1', nameSeen: 'Outra Pessoa', observedAt: NOW },
    });

    await apply(handoffEvent({ vinculo: vinculo({ personKey: PERSON_KEY_2 }), contacts: contacts([phone(PHONE_B)]) }));

    expect(db.vinculos.find((row) => row.externalId === 'vin_001')!.contactId).toBe(original.id);
    expect(db.contacts).toHaveLength(3);
    // O telefone do outro contato continuou com ele.
    expect(db.contactPhones.find((row) => row.phoneNumber === PHONE_B)!.contactId).toBe(byPhone.id);
  });

  it('2º outro vínculo com a mesma personKey, antes do dono do telefone', async () => {
    await apply(handoffEvent());
    const person = db.contacts[0]!;
    const byPhone = await addContact({ primaryPhone: PHONE_B });

    const second = handoffEvent({
      vinculo: vinculo({ vinculoId: 'vin_002', convenioId: 'conv_mun', convenioName: 'Prefeitura de Teste', matricula: '777' }),
      contacts: contacts([phone(PHONE_B)]),
    });
    expect(await apply(second)).toEqual({ id: second.id, status: 'applied' });

    expect(db.contacts).toHaveLength(2);
    expect(db.vinculos.map((row) => [row.externalId, row.contactId])).toEqual([
      ['vin_001', person.id],
      ['vin_002', person.id],
    ]);
    expect(parseVinculoMetadata(db.vinculos[1]!.metadata).handoff?.matchedBy).toBe('personKey');
    expect(db.leads).toHaveLength(1);
    expect(db.contactPhones.find((row) => row.phoneNumber === PHONE_B)!.contactId).toBe(byPhone.id);
  });

  it('3º o dono de algum dos telefones enviados (inclusive gravado em outro formato)', async () => {
    // Como o WhatsApp antigo grava: sem "+" e sem o nono dígito.
    const existing = await addContact({ fullName: '+55 62 9111-0001', primaryPhone: '556291110001' });

    await apply(handoffEvent({ vinculo: vinculo({ personKey: undefined }), contacts: contacts([phone(PHONE_C, { ranking: 1 }), phone(PHONE_A, { ranking: 2 })]) }));

    expect(db.contacts).toHaveLength(1);
    expect(db.vinculos[0]!.contactId).toBe(existing.id);
    expect(parseVinculoMetadata(db.vinculos[0]!.metadata).handoff?.matchedBy).toBe('phone');
    // O número já existente não é duplicado em outro formato; o novo é acrescentado; o principal não muda.
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual(['556291110001', PHONE_C]);
    expect(db.contacts[0]).toMatchObject({ primaryPhone: '556291110001', fullName: 'Pessoa Sintética Um' });
    expect(db.leads).toHaveLength(1);
  });

  it('4º cria quando nada casa; dono de telefone que é OUTRA pessoa (personKey diferente) não é reaproveitado', async () => {
    await apply(handoffEvent());
    const first = db.contacts[0]!;

    const other = handoffEvent({
      vinculo: vinculo({ vinculoId: 'vin_050', personKey: PERSON_KEY_2, nameSeen: 'Pessoa Sintética Dois', matricula: '000456' }),
      contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]),
    });
    expect(await apply(other)).toEqual({ id: other.id, status: 'applied' });

    expect(db.contacts).toHaveLength(2);
    const second = db.contacts[1]!;
    expect(second).toMatchObject({ fullName: 'Pessoa Sintética Dois', primaryPhone: PHONE_B });
    expect(db.vinculos[1]!.contactId).toBe(second.id);
    expect(db.contactPhones.map((row) => [row.phoneNumber, row.contactId])).toEqual([
      [PHONE_A, first.id],
      [PHONE_B, second.id],
    ]);
    expect(db.leads).toHaveLength(2);
  });
});

describe('telefone que já pertence a outro contato', () => {
  it('não é movido nem causa erro: é ignorado e registrado na proveniência (só hash e final)', async () => {
    const owner = await addContact({ fullName: 'Dono do Telefone', primaryPhone: PHONE_B });
    await apply(handoffEvent());

    const event = contactsUpdatedEvent({ contacts: contacts([phone(PHONE_B), phone(PHONE_C, { ranking: 2 })]) });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    const person = db.contacts.find((row) => row.id !== owner.id)!;
    // `contacts` é o conjunto completo: o telefone A, que a integração tinha posto e não veio mais (e nunca teve
    // conversa), sai; o C entra e vira o principal.
    expect(db.contactPhones.map((row) => [row.phoneNumber, row.contactId])).toEqual([
      [PHONE_B, owner.id],
      [PHONE_C, person.id],
    ]);
    expect(person.primaryPhone).toBe(PHONE_C);
    expect(owner.primaryPhone).toBe(PHONE_B);
    const provenance = parseVinculoMetadata(db.vinculos[0]!.metadata).contacts!.phones;
    const ignored = provenance.find((entry) => entry.hash === suppressionHash(PHONE_B))!;
    expect(ignored).toMatchObject({ status: 'OWNED_BY_OTHER_CONTACT', origin: null, last4: '0002' });
    expect(provenance.find((entry) => entry.hash === suppressionHash(PHONE_C))).toMatchObject({ status: 'ADDED', origin: 'margens', last4: '0003' });
    // A trilha nunca guarda o número: só hash e final.
    expect(JSON.stringify(db.vinculos)).not.toMatch(/5562991110/);
  });

  it('telefone marcado Não Me Perturbe nunca é gravado', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A, { doNotDisturb: true }), phone(PHONE_B, { doNotDisturb: false })]) }));
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_B]);
    expect(db.contacts[0]!.primaryPhone).toBe(PHONE_B);
    expect(parseVinculoMetadata(db.vinculos[0]!.metadata).contacts!.phones.find((entry) => entry.hash === suppressionHash(PHONE_A))).toMatchObject({
      status: 'DO_NOT_DISTURB',
    });
  });
});

describe('consentimento', () => {
  it('válido: cria ContactConsent CONSENT/DIRECT com texto, data e a evidência de origem', async () => {
    const event = handoffEvent({ contacts: contacts([phone(PHONE_B, { ranking: 1 }), phone(PHONE_A, { ranking: 2 })]), consent: consent() });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(consentRows()).toHaveLength(1);
    const stored = consentRows()[0]!;
    expect(stored).toMatchObject({
      tenantId: 't1',
      contactId: db.contacts[0]!.id,
      legalBasis: 'CONSENT',
      sourceType: 'DIRECT',
      consentText: 'Posso enviar a proposta pelo WhatsApp neste número? Sim.',
      revokedAt: null,
      recordedById: null,
    });
    expect((stored.collectedAt as Date).toISOString()).toBe('2026-11-24T13:00:00.000Z');
    expect(stored.source).toBe(`Margens (ligação) · declarado por Operadora Teste [mg-user-1] · vínculo vin_001 · evento ${event.id} · telefone final 0001`);
    // O telefone do aceite vira o principal: é para ele que o primeiro contato vai sair.
    expect(db.contacts[0]!.primaryPhone).toBe(PHONE_A);

    // Outro encaminhamento com a MESMA declaração não empilha registros.
    await apply(handoffEvent({ consent: consent() }));
    expect(consentRows()).toHaveLength(1);
  });

  it.each([
    ['data no futuro', { collectedAt: '2026-11-24T14:30:00.000Z' }],
    ['telefone que não está entre os enviados', { phoneE164: PHONE_C }],
    ['texto vazio', { consentText: '   ' }],
    ['base legal que não é CONSENT', { legalBasis: 'LEGITIMATE_INTEREST' }],
    ['origem que não é DIRECT', { source: 'PARTNER' }],
    ['sem quem declarou', { attestedBy: undefined }],
  ])('inválido (%s): o lead entra sem consentimento e o resultado traz CONSENT_INVALID', async (_label, overrides) => {
    const event = handoffEvent({ consent: consent(overrides) });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['CONSENT_INVALID'] });
    expect(consentRows()).toEqual([]);
    expect(db.leads).toHaveLength(1);
    expect(db.vinculos).toHaveLength(1);
  });

  it('inválido quando o telefone do aceite é de OUTRO contato (não ficou associado a este)', async () => {
    await addContact({ fullName: 'Dono do Telefone', primaryPhone: PHONE_A });
    const event = handoffEvent({
      vinculo: vinculo({ personKey: PERSON_KEY_2 }),
      contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]),
      consent: consent(),
    });
    // O dono do telefone é reaproveitado (regra 3) — aí o aceite vale. Para forçar "outro contato", o dono é de outra pessoa.
    await state.prisma.contactVinculo!.create({
      data: { tenantId: 't1', contactId: db.contacts[0]!.id, externalId: 'vin_dono', personKey: PERSON_KEY_1, convenioId: 'c', convenioName: 'C', orgSeen: 'O', matricula: '1', nameSeen: 'Dono', observedAt: NOW },
    });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['CONSENT_INVALID'] });
    expect(consentRows()).toEqual([]);
    expect(db.contacts).toHaveLength(2);
  });

  it('inválido quando o aceite é para um telefone que não é o principal do contato (o envio sairia para outro número)', async () => {
    await addContact({ fullName: 'Contato Antigo', primaryPhone: PHONE_B });
    const event = handoffEvent({ vinculo: vinculo({ personKey: undefined }), contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]), consent: consent() });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['CONSENT_INVALID'] });
    expect(db.contacts).toHaveLength(1);
    expect(db.contacts[0]!.primaryPhone).toBe(PHONE_B);
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_B, PHONE_A]);
    expect(consentRows()).toEqual([]);
  });

  it.each(['OPT_OUT', 'NAO_ME_PERTURBE', 'DECEASED'])('telefone na lista de supressão (%s): não cria consentimento nem derruba a supressão', async (reason) => {
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: suppressionHash(PHONE_A), phoneLast4: '0001', reason, createdAt: new Date(NOW.getTime() - 86_400_000), expiresAt: null });
    const event = handoffEvent({ consent: consent() });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['CONSENT_INVALID'] });
    expect(consentRows()).toEqual([]);
    expect(db.suppressions).toHaveLength(1);
    expect(db.leads).toHaveLength(1);
  });

  it('supressão de OUTRO tenant para o mesmo número não interfere', async () => {
    db.suppressions.push({ id: 's1', tenantId: 't2', phoneHash: suppressionHash(PHONE_A), phoneLast4: '0001', reason: 'OPT_OUT', createdAt: NOW, expiresAt: null });
    const event = handoffEvent({ consent: consent() });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    expect(consentRows()).toHaveLength(1);
  });

  it('depois de um DO_NOT_CONTACT, a reversão no Margens não vale: novo aceite pelo evento é recusado', async () => {
    await apply(handoffEvent({ consent: consent() }));
    await apply(suppressedEvent());
    expect(consentRows()[0]!.revokedAt).toEqual(NOW);

    const again = handoffEvent({ contacts: contacts([phone(PHONE_C)]), consent: consent({ phoneE164: PHONE_C, collectedAt: '2026-11-24T13:50:00.000Z' }) });
    expect(await apply(again)).toEqual({ id: again.id, status: 'applied', warnings: ['CONSENT_INVALID'] });
    expect(consentRows().filter((row) => row.revokedAt === null)).toEqual([]);
    expect(db.vinculos[0]).toMatchObject({ suppressionReason: 'DO_NOT_CONTACT' });
  });

  it('nenhum outro evento cria consentimento', async () => {
    await apply(handoffEvent());
    await apply(marginUpdatedEvent());
    await apply(contactsUpdatedEvent({ contacts: { ...contacts([phone(PHONE_B)]), consent: consent({ phoneE164: PHONE_B }) }, consent: consent({ phoneE164: PHONE_B }) }));
    await apply(contactsUpdatedEvent({ contacts: null }));
    expect(consentRows()).toEqual([]);
  });
});

describe('vinculo.margin_updated', () => {
  it('substitui o conjunto de margens quando observedAt é mais novo', async () => {
    await apply(handoffEvent({ vinculo: vinculo({ margins: [margin(), margin({ product: 'CREDIT_CARD' })] }) }));
    const event = marginUpdatedEvent({ situation: 'AFASTADO' });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    // O produto que não veio na leitura nova deixa de ser vigente.
    expect(db.margins.map((row) => [row.product, row.availableCents])).toEqual([['PAYROLL_LOAN', 80_000]]);
    expect(db.vinculos[0]).toMatchObject({ situation: 'AFASTADO' });
    expect((db.vinculos[0]!.observedAt as Date).toISOString()).toBe('2026-11-24T13:00:00.000Z');
  });

  it('leitura igual ou mais antiga é aceita sem alterar nada', async () => {
    await apply(handoffEvent());
    for (const observedAt of ['2026-11-24T12:00:00.000Z', '2026-11-23T12:00:00.000Z']) {
      const event = marginUpdatedEvent({ observedAt, margins: [margin({ availableCents: 1, observedAt })], situation: 'DESLIGADO' });
      expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    }
    expect(db.margins.map((row) => row.availableCents)).toEqual([100_000]);
    expect(db.vinculos[0]).toMatchObject({ situation: 'ATIVO' });
  });

  it('vínculo desconhecido → UNKNOWN_VINCULO, sem marcador de idempotência', async () => {
    const event = marginUpdatedEvent({ vinculoId: 'vin_nao_existe' });
    expect(await apply(event)).toEqual({ id: event.id, status: 'rejected', code: 'UNKNOWN_VINCULO' });
    expect(db.processedEvents).toEqual([]);
  });
});

describe('vinculo.contacts_updated', () => {
  it('acrescenta telefones e e-mails novos e renova a proveniência, sem remover nada', async () => {
    await apply(handoffEvent());
    const event = contactsUpdatedEvent({
      contacts: contacts([phone(PHONE_A), phone(PHONE_B)], { emails: ['novo@exemplo.com'], source: 'Outra Fonte', enrichedAt: '2026-11-24T13:20:00.000Z', expiresAt: undefined }),
    });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_A, PHONE_B]);
    expect(db.contactEmails.map((row) => row.email)).toEqual(['novo@exemplo.com']);
    expect(db.contacts[0]).toMatchObject({ primaryPhone: PHONE_A, primaryEmail: 'novo@exemplo.com' });
    expect(db.vinculos[0]).toMatchObject({ contactsSource: 'Outra Fonte', contactsExpiresAt: null, contactsExpiredAt: null });
  });

  it('contacts: null marca o vencimento e remove os telefones do Margens sem conversa (e os e-mails)', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })], { emails: ['pessoa@exemplo.com'] }) }));
    const event = contactsUpdatedEvent({ contacts: null }, { occurredAt: '2026-12-24T12:30:00.000Z' });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(db.contactPhones).toEqual([]);
    expect(db.contactEmails).toEqual([]);
    expect(db.contacts[0]).toMatchObject({ primaryPhone: null, primaryEmail: null });
    expect((db.vinculos[0]!.contactsExpiredAt as Date).toISOString()).toBe('2026-12-24T12:30:00.000Z');
    const provenance = parseVinculoMetadata(db.vinculos[0]!.metadata).contacts!;
    expect(provenance.phones.map((entry) => entry.status)).toEqual(['REMOVED_EXPIRED', 'REMOVED_EXPIRED']);
    expect(provenance.emails.map((entry) => [entry.status, entry.masked])).toEqual([['REMOVED_EXPIRED', 'p***@exemplo.com']]);
    // Depois do vencimento não sobra o número nem o e-mail em lugar nenhum.
    expect(JSON.stringify(db)).not.toContain(PHONE_A.slice(1));
    expect(JSON.stringify(db)).not.toContain('pessoa@exemplo.com');
    // O lead e o vínculo continuam.
    expect(db.leads).toHaveLength(1);
    expect(db.vinculos).toHaveLength(1);
  });

  it('telefone que já tem conversa fica; os que nunca tiveram mensagem saem', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) }));
    const contact = db.contacts[0]!;
    db.tickets.push({ id: 'tk1', tenantId: 't1', contactId: contact.id, metadata: { whatsapp: { phone: PHONE_A, remoteJid: '5562991110001@s.whatsapp.net' } } });
    db.messages.push({ id: 'm1', tenantId: 't1', ticketId: 'tk1', contactId: contact.id, direction: 'INBOUND' });

    await apply(contactsUpdatedEvent({ contacts: null }));

    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_A]);
    expect(contact.primaryPhone).toBe(PHONE_A);
    const provenance = parseVinculoMetadata(db.vinculos[0]!.metadata).contacts!.phones;
    expect(provenance.map((entry) => entry.status)).toEqual(['KEPT_CONVERSATION', 'REMOVED_EXPIRED']);
  });

  it('não remove telefone que já era do contato antes do Margens nem o que outro vínculo vigente ainda fornece', async () => {
    const existing = await addContact({ fullName: 'Pessoa Sintética Um', primaryPhone: PHONE_C });
    await apply(handoffEvent({ vinculo: vinculo({ personKey: undefined }), contacts: contacts([phone(PHONE_C), phone(PHONE_A, { ranking: 2 })]) }));
    await state.prisma.contactVinculo!.update({ where: { id: db.vinculos[0]!.id }, data: { personKey: PERSON_KEY_1 } });
    await apply(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', matricula: '777' }), contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]) }));
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_C, PHONE_A, PHONE_B]);

    await apply(contactsUpdatedEvent({ vinculoId: 'vin_001', contacts: null }));
    // PHONE_C já era do contato; PHONE_A ainda vem do vin_002.
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_C, PHONE_A, PHONE_B]);

    await apply(contactsUpdatedEvent({ vinculoId: 'vin_002', contacts: null }));
    expect(db.contactPhones.map((row) => row.phoneNumber)).toEqual([PHONE_C]);
    expect(existing.primaryPhone).toBe(PHONE_C);
  });

  it('vínculo desconhecido → UNKNOWN_VINCULO', async () => {
    const event = contactsUpdatedEvent();
    expect(await apply(event)).toEqual({ id: event.id, status: 'rejected', code: 'UNKNOWN_VINCULO' });
    expect(db.contactPhones).toEqual([]);
  });
});

describe('vinculo.suppressed', () => {
  it('DO_NOT_CONTACT: supressão OPT_OUT por telefone, consentimentos revogados e nenhuma mensagem enviada', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]), consent: consent() }));
    expect(consentRows()[0]!.revokedAt).toBeNull();

    const event = suppressedEvent({ phones: [PHONE_A] }, { occurredAt: '2026-11-24T13:40:00.000Z' });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    // Os telefones do evento e os que o contato já tinha.
    expect(db.suppressions.map((row) => [row.reason, row.phoneHash, row.source, row.tenantId])).toEqual([
      ['OPT_OUT', suppressionHash(PHONE_A), 'margens:do_not_contact', 't1'],
      ['OPT_OUT', suppressionHash(PHONE_B), 'margens:do_not_contact', 't1'],
    ]);
    expect(consentRows()[0]!.revokedAt).toEqual(NOW);
    expect(db.outreachEvents.map((row) => [row.type, row.code])).toEqual([
      ['SUPPRESSION_ADDED', 'OPT_OUT'],
      ['SUPPRESSION_ADDED', 'OPT_OUT'],
      ['OPT_OUT_RECEIVED', 'MARGENS'],
    ]);
    expect(db.outreachEvents[2]!.details).toMatchObject({ confirmationSent: false, eventId: event.id });
    // Não há mensagem nem ticket: a confirmação do opt-out não é enviada por esta via.
    expect(db.messages).toEqual([]);
    expect(db.tickets).toEqual([]);
    expect(db.vinculos[0]).toMatchObject({ suppressionReason: 'DO_NOT_CONTACT' });
    expect((db.vinculos[0]!.suppressedAt as Date).toISOString()).toBe('2026-11-24T13:40:00.000Z');
    // Pedido do titular não é óbito: o contato não é bloqueado nem marcado.
    expect(db.contacts[0]).toMatchObject({ isBlocked: false, deceasedAt: null });
  });

  it('DECEASED: bloqueia o contato, grava a data de óbito e suprime os telefones com DECEASED', async () => {
    await apply(handoffEvent({ contacts: contacts([phone(PHONE_A), phone(PHONE_B, { ranking: 2 })]), consent: consent() }));
    await apply(handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_002', matricula: '777' }), contacts: null }));

    const event = suppressedEvent({ reason: 'DECEASED', phones: [PHONE_A, PHONE_C] }, { occurredAt: '2026-11-24T13:40:00.000Z' });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied' });

    expect(db.contacts[0]!.isBlocked).toBe(true);
    expect((db.contacts[0]!.deceasedAt as Date).toISOString()).toBe('2026-11-24T13:40:00.000Z');
    expect(db.suppressions.map((row) => [row.reason, row.phoneHash])).toEqual([
      ['DECEASED', suppressionHash(PHONE_A)],
      ['DECEASED', suppressionHash(PHONE_C)],
      ['DECEASED', suppressionHash(PHONE_B)],
    ]);
    expect(consentRows()[0]!.revokedAt).toEqual(NOW);
    // Vale para a pessoa: todos os vínculos com a mesma personKey.
    expect(db.vinculos.map((row) => row.suppressionReason)).toEqual(['DECEASED', 'DECEASED']);

    // Um DO_NOT_CONTACT posterior não rebaixa a marca de óbito nem a data.
    await apply(suppressedEvent({ reason: 'DO_NOT_CONTACT' }, { occurredAt: '2026-11-25T10:00:00.000Z' }));
    expect(db.vinculos.map((row) => row.suppressionReason)).toEqual(['DECEASED', 'DECEASED']);
    expect((db.contacts[0]!.deceasedAt as Date).toISOString()).toBe('2026-11-24T13:40:00.000Z');

    // Telefone novo de contato com óbito já entra suprimido, e não recebe consentimento.
    const late = contactsUpdatedEvent({ contacts: contacts([phone('+5562991110009')]) });
    await apply(late);
    expect(db.suppressions.some((row) => row.reason === 'DECEASED' && row.phoneHash === suppressionHash('+5562991110009'))).toBe(true);
  });

  it('aplica a supressão por telefone mesmo com vínculo desconhecido, sem bloquear contato por coincidência de número', async () => {
    const bystander = await addContact({ fullName: 'Outro Contato', primaryPhone: PHONE_A });
    db.consents.push({ id: 'k1', tenantId: 't1', contactId: bystander.id, legalBasis: 'CONSENT', revokedAt: null, createdAt: NOW });

    const event = suppressedEvent({ vinculoId: 'vin_nao_existe', personKey: PERSON_KEY_2, reason: 'DECEASED', phones: [PHONE_A, 'telefone-ruim'] });
    expect(await apply(event)).toEqual({ id: event.id, status: 'applied', warnings: ['INVALID_PHONE', 'UNKNOWN_VINCULO'] });

    expect(db.suppressions.map((row) => [row.reason, row.phoneHash])).toEqual([['DECEASED', suppressionHash(PHONE_A)]]);
    expect(consentRows()[0]!.revokedAt).toEqual(NOW);
    expect(bystander).toMatchObject({ isBlocked: false, deceasedAt: null });
  });

  it('é idempotente por telefone: repetir o motivo não duplica entradas', async () => {
    await apply(handoffEvent());
    await apply(suppressedEvent());
    await apply(suppressedEvent());
    expect(db.suppressions).toHaveLength(1);
    expect(db.outreachEvents.filter((row) => row.type === 'SUPPRESSION_ADDED')).toHaveLength(1);
  });
});

describe('idempotência', () => {
  it('o mesmo id não é aplicado duas vezes, nem no mesmo lote nem em reenvio', async () => {
    const event = handoffEvent({ note: 'Anotação única' });
    const first = await run([event, event]);
    expect(first.results).toEqual([
      { id: event.id, status: 'applied' },
      { id: event.id, status: 'duplicate' },
    ]);
    // Reenvio com o corpo alterado: o id já aplicado vence, nada muda.
    const resent = await run([{ ...event, data: { ...(event.data as object), note: 'Outra', vinculo: vinculo({ situation: 'MUDOU' }) } }]);
    expect(resent.results).toEqual([{ id: event.id, status: 'duplicate' }]);
    expect(db.vinculos).toHaveLength(1);
    expect(db.vinculos[0]).toMatchObject({ situation: 'ATIVO' });
    expect(db.leadActivities.map((row) => row.type)).toEqual(['CREATED', 'NOTE_ADDED']);
    expect(db.processedEvents).toHaveLength(1);
    expect(db.processedEvents[0]).toMatchObject({ id: `margens:t1:${event.id}`, source: 'margens', cursor: 'vinculo.handoff' });
    // O marcador não guarda dado pessoal.
    expect(JSON.stringify(db.processedEvents[0])).not.toMatch(/Sintética|5562991110001|111\.222/);
  });

  it('evento rejeitado não é marcado: o reenvio é avaliado de novo', async () => {
    const update = marginUpdatedEvent();
    expect(await apply(update)).toMatchObject({ status: 'rejected', code: 'UNKNOWN_VINCULO' });
    await apply(handoffEvent());
    expect(await apply(update)).toEqual({ id: update.id, status: 'applied' });
  });
});

describe('isolamento entre tenants', () => {
  it('o mesmo vínculo, pessoa, telefone e id de evento em dois tenants não se misturam', async () => {
    const event = handoffEvent({ consent: consent() });
    expect(await apply(event, 't1')).toEqual({ id: event.id, status: 'applied' });
    // Mesmo id de evento vindo por outra credencial/tenant é OUTRO evento (não "duplicate").
    expect(await apply(event, 't2')).toEqual({ id: event.id, status: 'applied' });

    expect(db.contacts.map((row) => row.tenantId)).toEqual(['t1', 't2']);
    expect(db.vinculos.map((row) => [row.tenantId, row.contactId])).toEqual([
      ['t1', db.contacts[0]!.id],
      ['t2', db.contacts[1]!.id],
    ]);
    expect(db.contactPhones.map((row) => [row.tenantId, row.contactId])).toEqual([
      ['t1', db.contacts[0]!.id],
      ['t2', db.contacts[1]!.id],
    ]);
    expect(db.leads.map((row) => row.tenantId)).toEqual(['t1', 't2']);
    expect(consentRows().map((row) => row.tenantId)).toEqual(['t1', 't2']);

    // Atualização e supressão de um tenant não alcançam o outro.
    await apply(marginUpdatedEvent(), 't2');
    await apply(suppressedEvent({ reason: 'DECEASED' }), 't2');
    expect(db.margins.map((row) => [row.tenantId, row.availableCents])).toEqual([
      ['t1', 100_000],
      ['t2', 80_000],
    ]);
    expect(db.suppressions.map((row) => row.tenantId)).toEqual(['t2']);
    expect(db.contacts.map((row) => [row.tenantId, row.isBlocked])).toEqual([
      ['t1', false],
      ['t2', true],
    ]);
    expect(consentRows().map((row) => [row.tenantId, row.revokedAt === null])).toEqual([
      ['t1', true],
      ['t2', false],
    ]);
    expect(db.vinculos.map((row) => [row.tenantId, row.suppressionReason])).toEqual([
      ['t1', null],
      ['t2', 'DECEASED'],
    ]);
  });

  it('vínculo de outro tenant é desconhecido para este', async () => {
    await apply(handoffEvent(), 't1');
    const update = marginUpdatedEvent();
    expect(await apply(update, 't2')).toEqual({ id: update.id, status: 'rejected', code: 'UNKNOWN_VINCULO' });
    const expire = contactsUpdatedEvent({ contacts: null });
    expect(await apply(expire, 't2')).toEqual({ id: expire.id, status: 'rejected', code: 'UNKNOWN_VINCULO' });
    expect(db.margins.map((row) => row.availableCents)).toEqual([100_000]);
    expect(db.contactPhones).toHaveLength(1);
  });
});

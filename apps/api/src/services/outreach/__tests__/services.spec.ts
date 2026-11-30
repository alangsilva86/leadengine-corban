import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, ENABLED_OUTREACH, type FakeDb } from './fake-prisma';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as Record<string, unknown> }));

vi.mock('../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { handleInboundOptOut } from '../opt-out-service';
import { applyInstanceStateSignal, handleRestrictedAck } from '../instance-state';
import { recordConsent, revokeConsentsForPhone } from '../consent';
import { importSuppressions, looksLikeBrazilianPhone, parseSuppressionImportBody } from '../suppression';
import { fingerprintPhone } from '../phone-hash';
import { parseOutreachSettings } from '../settings';

const NOW = new Date('2026-11-24T14:00:00.000Z');
const HOUR = 3_600_000;

const seed = () => {
  const db = createFakeDb();
  db.tenants.push({ id: 't1', settings: { outreach: { ...ENABLED_OUTREACH, optOutConfirmation: 'Tudo certo, removido.' } } });
  db.contacts.push({ id: 'c1', tenantId: 't1', primaryPhone: '+5511988887777' });
  db.instances.push({ id: 'i1', tenantId: 't1', brokerId: 'b1', metadata: { displayName: 'Principal' } });
  db.consents.push({ id: 'k1', tenantId: 't1', contactId: 'c1', legalBasis: 'CONSENT', revokedAt: null, createdAt: new Date(NOW.getTime() - HOUR) });
  state.db = db;
  state.prisma = createFakePrisma(db);
  return db;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('opt-out recebido', () => {
  const run = (db: FakeDb, text: string, sendMessage = vi.fn(async () => ({}))) =>
    handleInboundOptOut({
      tenantId: 't1',
      ticketId: 'ticket-1',
      contactId: 'c1',
      instanceId: 'i1',
      phone: '+5511988887777',
      messageId: `m-${db.events.length}`,
      text,
      sendMessage,
      loadSettings: async () => parseOutreachSettings(db.tenants[0]!.settings),
    });

  it('suprime o telefone (tenant inteiro), revoga consentimentos e envia UMA confirmação', async () => {
    const db = seed();
    const sendMessage = vi.fn(async () => ({}));
    const result = await run(db, 'SAIR', sendMessage);
    expect(result).toEqual({ matched: true, keyword: 'sair', suppressionCreated: true, confirmationSent: true });
    expect(db.suppressions).toEqual([
      expect.objectContaining({ tenantId: 't1', reason: 'OPT_OUT', phoneHash: fingerprintPhone('+5511988887777')!.hash, phoneLast4: '7777' }),
    ]);
    expect(db.consents[0]!.revokedAt).toEqual(NOW);
    expect(db.events.map((event) => event.type)).toEqual(['SUPPRESSION_ADDED', 'OPT_OUT_RECEIVED']);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      't1',
      undefined,
      expect.objectContaining({
        ticketId: 'ticket-1',
        direction: 'OUTBOUND',
        content: 'Tudo certo, removido.',
        instanceId: 'i1',
        idempotencyKey: `outreach-optout:${db.suppressions[0]!.id}`,
      }),
      { outreachPurpose: 'OPT_OUT_CONFIRMATION' }
    );
  });

  it('é idempotente: um segundo "SAIR" não reenvia a confirmação', async () => {
    const db = seed();
    const sendMessage = vi.fn(async () => ({}));
    await run(db, 'sair', sendMessage);
    const second = await run(db, 'Pare por favor', sendMessage);
    expect(second).toMatchObject({ matched: true, suppressionCreated: false, confirmationSent: false });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(db.suppressions).toHaveLength(1);
    expect(db.events.filter((event) => event.type === 'OPT_OUT_RECEIVED')).toHaveLength(2);
  });

  it('um novo pedido de saída revoga consentimentos registrados depois do opt-out anterior (sem reenviar a confirmação)', async () => {
    const db = seed();
    const sendMessage = vi.fn(async () => ({}));
    await run(db, 'SAIR', sendMessage);
    // Consentimento gravado depois do opt-out sem a reversão explícita (ex.: importação direta no banco).
    db.consents.push({ id: 'k2', tenantId: 't1', contactId: 'c1', legalBasis: 'CONSENT', revokedAt: null, createdAt: NOW });
    const later = new Date(NOW.getTime() + HOUR);
    const second = await handleInboundOptOut({
      tenantId: 't1',
      ticketId: 'ticket-1',
      contactId: 'c1',
      instanceId: 'i1',
      phone: '+5511988887777',
      messageId: 'm-2',
      text: 'para',
      sendMessage,
      loadSettings: async () => parseOutreachSettings(db.tenants[0]!.settings),
      now: later,
    });
    expect(second).toMatchObject({ matched: true, keyword: 'para', suppressionCreated: false, confirmationSent: false });
    expect(db.consents.find((consent) => consent.id === 'k2')!.revokedAt).toEqual(later);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('sem telefone do contato: registra o pedido e revoga, mas não suprime nem confirma', async () => {
    const db = seed();
    const sendMessage = vi.fn(async () => ({}));
    const result = await handleInboundOptOut({
      tenantId: 't1',
      ticketId: 'ticket-1',
      contactId: 'c1',
      instanceId: 'i1',
      phone: null,
      messageId: 'm-1',
      text: 'SAIR',
      sendMessage,
      loadSettings: async () => parseOutreachSettings(db.tenants[0]!.settings),
    });
    expect(result).toMatchObject({ matched: true, suppressionCreated: false, confirmationSent: false });
    expect(db.suppressions).toHaveLength(0);
    expect(db.consents[0]!.revokedAt).toEqual(NOW);
    expect(db.events).toEqual([
      expect.objectContaining({ type: 'OPT_OUT_RECEIVED', details: expect.objectContaining({ phoneMissing: true }) }),
    ]);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('não reage a mensagens comuns e não derruba o pipeline se a confirmação falhar', async () => {
    const db = seed();
    expect(await run(db, 'quero sair do aluguel')).toEqual({ matched: false });
    expect(db.suppressions).toHaveLength(0);
    const failing = vi.fn(async () => {
      throw new Error('CONTACT_OPTED_OUT');
    });
    await expect(run(db, 'não me perturbe', failing)).resolves.toMatchObject({ suppressionCreated: true, confirmationSent: false });
  });
});

describe('estado do número: persistência', () => {
  it('WHATSAPP_INSTANCE_STATE grava metadata.outreach sem apagar outras chaves e registra transições', async () => {
    const db = seed();
    const applied = await applyInstanceStateSignal({
      tenantId: 't1',
      instanceId: 'i1',
      signal: { restrictionActive: true, restrictionEndsAt: '2026-11-25T00:00:00.000Z', newChatCapStatus: 'FIRST_WARNING', connected: true },
      source: 'webhook',
      now: NOW,
    });
    expect(applied?.events.map((event) => event.type)).toEqual(['RESTRICTION_DETECTED', 'CAP_WARNING']);
    const metadata = db.instances[0]!.metadata as Record<string, unknown>;
    expect(metadata.displayName).toBe('Principal');
    expect(metadata.outreach).toMatchObject({
      restriction: { active: true, endsAt: '2026-11-25T00:00:00.000Z' },
      pausedUntil: '2026-11-26T00:00:00.000Z',
      capStatus: 'FIRST_WARNING',
      stateSource: 'webhook',
    });
    expect(db.events.map((event) => `${event.type}:${event.code}:${event.instanceId}`)).toEqual([
      'RESTRICTION_DETECTED:REACHOUT_TIMELOCK:i1',
      'CAP_WARNING:FIRST_WARNING:i1',
    ]);
    // Mesmo estado de novo (o broker deduplica, mas um retry pode repetir): sem eventos novos.
    await applyInstanceStateSignal({ tenantId: 't1', instanceId: 'i1', signal: { restrictionActive: true, newChatCapStatus: 'FIRST_WARNING' }, source: 'webhook', now: NOW });
    expect(db.events).toHaveLength(2);
    expect(await applyInstanceStateSignal({ tenantId: 'other', instanceId: 'i1', signal: { connected: true }, source: 'webhook' })).toBeNull();
  });

  it('ack 463 pausa por 24 h e deduplica rajadas', async () => {
    const db = seed();
    const first = await handleRestrictedAck({ tenantId: 't1', instanceId: 'i1', messageId: 'm1', errorText: 'restricted', now: NOW });
    expect(first).toEqual({ paused: true, pausedUntil: '2026-11-25T14:00:00.000Z', deduplicated: false });
    const second = await handleRestrictedAck({ tenantId: 't1', instanceId: 'i1', messageId: 'm2', now: new Date(NOW.getTime() + 60_000) });
    expect(second.deduplicated).toBe(true);
    expect(db.events).toEqual([
      expect.objectContaining({ type: 'RESTRICTION_DETECTED', code: '463', messageId: 'm1', details: expect.objectContaining({ pausedUntil: '2026-11-25T14:00:00.000Z' }) }),
    ]);
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach).toMatchObject({
      pausedUntil: '2026-11-25T14:00:00.000Z',
      pauseReason: 'REACHOUT_RESTRICTED_463',
    });
    // Um WHATSAPP_INSTANCE_STATE com o timelock refina (estende) a pausa.
    await applyInstanceStateSignal({ tenantId: 't1', instanceId: 'i1', signal: { restrictionActive: true, restrictionEndsAt: '2026-11-27T00:00:00.000Z' }, source: 'webhook', now: NOW });
    expect((db.instances[0]!.metadata as { outreach: Record<string, unknown> }).outreach.pausedUntil).toBe('2026-11-28T00:00:00.000Z');
  });
});

describe('consentimento e supressão', () => {
  it('com OPT_OUT exige acknowledgeOptOutReversal e consentimento posterior ao opt-out (senão 409, nada muda)', async () => {
    const db = seed();
    const hash = fingerprintPhone('+5511988887777')!.hash;
    const optedOutAt = new Date(NOW.getTime() - HOUR);
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hash, reason: 'OPT_OUT', createdAt: optedOutAt });
    const input = { legalBasis: 'CONSENT' as const, sourceType: 'DIRECT' as const, source: 'ligação', collectedAt: NOW, consentText: 'Aceito' };
    await expect(recordConsent({ tenantId: 't1', contactId: 'c1', input })).rejects.toMatchObject({
      code: 'CONTACT_OPTED_OUT',
      status: 409,
      details: { reason: 'OPT_OUT_REVERSAL_NOT_ACKNOWLEDGED', requiredField: 'acknowledgeOptOutReversal' },
    });
    await expect(
      recordConsent({ tenantId: 't1', contactId: 'c1', input: { ...input, acknowledgeOptOutReversal: true, collectedAt: new Date(optedOutAt.getTime() - HOUR) } })
    ).rejects.toMatchObject({ code: 'CONTACT_OPTED_OUT', details: { reason: 'CONSENT_PREDATES_OPT_OUT' } });
    expect(db.suppressions).toHaveLength(1);
    expect(db.consents).toHaveLength(1);
    expect(db.events).toEqual([]);
  });

  it('novo CONSENT confirmado remove o OPT_OUT do telefone (SUPPRESSION_REMOVED com quem/quando/consentimento) e mantém outras listas', async () => {
    const db = seed();
    const hash = fingerprintPhone('+5511988887777')!.hash;
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: hash, reason: 'OPT_OUT', createdAt: new Date(NOW.getTime() - HOUR) });
    db.suppressions.push({ id: 's2', tenantId: 't1', phoneHash: hash, reason: 'NAO_ME_PERTURBE', createdAt: NOW });
    const { consent, optOutCleared } = await recordConsent({
      tenantId: 't1',
      contactId: 'c1',
      recordedById: 'u1',
      input: {
        legalBasis: 'CONSENT',
        sourceType: 'DIRECT',
        source: 'ligação gravada 2026-11-24',
        collectedAt: NOW,
        consentText: 'Aceito receber mensagens',
        acknowledgeOptOutReversal: true,
      },
    });
    expect(consent).toMatchObject({ tenantId: 't1', contactId: 'c1', recordedById: 'u1', legalBasis: 'CONSENT' });
    expect(optOutCleared).toBe(1);
    expect(db.suppressions.map((entry) => entry.reason)).toEqual(['NAO_ME_PERTURBE']);
    expect(db.events).toEqual([
      expect.objectContaining({
        type: 'SUPPRESSION_REMOVED',
        code: 'OPT_OUT',
        contactId: 'c1',
        details: expect.objectContaining({
          cause: 'NEW_CONSENT',
          removedById: 'u1',
          consentId: consent.id,
          acknowledgedOptOutReversal: true,
          reversedAt: NOW.toISOString(),
        }),
      }),
    ]);
  });

  it('base LEGITIMATE_INTEREST não derruba o opt-out', async () => {
    const db = seed();
    db.suppressions.push({ id: 's1', tenantId: 't1', phoneHash: fingerprintPhone('+5511988887777')!.hash, reason: 'OPT_OUT', createdAt: NOW });
    const { optOutCleared } = await recordConsent({
      tenantId: 't1',
      contactId: 'c1',
      input: { legalBasis: 'LEGITIMATE_INTEREST', sourceType: 'PARTNER', source: 'parceiro', collectedAt: NOW, consentText: 'x' },
    });
    expect(optOutCleared).toBe(0);
    expect(db.suppressions).toHaveLength(1);
  });

  it('opt-out pelo telefone revoga consentimentos de todos os contatos com o número (principal ou secundário, em qualquer formato)', async () => {
    const db = seed();
    db.contacts.push({ id: 'c2', tenantId: 't1', primaryPhone: '5511988887777' });
    db.contacts.push({ id: 'c3', tenantId: 't1', primaryPhone: '+5521977776666' });
    db.contacts.push({ id: 'c4', tenantId: 't2', primaryPhone: '+5511988887777' });
    db.contactPhones.push({ id: 'p1', tenantId: 't1', contactId: 'c3', phoneNumber: '551188887777' });
    db.consents.push({ id: 'k2', tenantId: 't1', contactId: 'c2', legalBasis: 'CONSENT', revokedAt: null, createdAt: NOW });
    db.consents.push({ id: 'k3', tenantId: 't1', contactId: 'c3', legalBasis: 'CONSENT', revokedAt: null, createdAt: NOW });
    db.consents.push({ id: 'k4', tenantId: 't2', contactId: 'c4', legalBasis: 'CONSENT', revokedAt: null, createdAt: NOW });
    expect(await revokeConsentsForPhone('t1', '(11) 98888-7777', NOW)).toBe(3);
    expect(db.consents.filter((consent) => consent.revokedAt).map((consent) => consent.id).sort()).toEqual(['k1', 'k2', 'k3']);
    expect(await revokeConsentsForPhone('t1', '123', NOW)).toBe(0);
    expect(await revokeConsentsForPhone('t1', '+55 31 99999-0000', NOW)).toBe(0);
  });

  it('importação sem cabeçalho só aceita células com cara de telefone brasileiro', async () => {
    for (const phone of ['(11) 98888-7777', '+55 11 98888-7777', '011 3333-4444', '5511988887777', '21 8888-7777']) {
      expect(looksLikeBrazilianPhone(phone)).toBe(true);
    }
    for (const cell of ['24/11/2026', '2026-11-24', '123.456.789-09', '12.345.678/0001-90', '(11) 88888-7777', '(10) 98888-7777', '12345', 'Maria']) {
      expect(looksLikeBrazilianPhone(cell)).toBe(false);
    }
    // 0 + código de operadora (inclusive "0xx"); na dúvida (DDD com 0, assinante inválido) fica de fora.
    for (const phone of ['0 21 11 91234-5678', '0xx21 11 91234-5678', '015 11 3333-4444']) {
      expect(looksLikeBrazilianPhone(phone)).toBe(true);
    }
    for (const cell of ['0 21 01 91234-5678', '0 21 11 81234-5678', '0yy21 11 91234-5678']) {
      expect(looksLikeBrazilianPhone(cell)).toBe(false);
    }
    expect(parseSuppressionImportBody('11988887777\nMaria;24/11/2026;(21) 97777-6666\n123.456.789-09;11988887777;21977776666\n')).toEqual([
      '11988887777',
      '(21) 97777-6666',
      '',
    ]);
  });

  it('importa listas: normaliza, deduplica e conta inválidos', async () => {
    const db = seed();
    db.suppressions.push({ id: 's0', tenantId: 't1', phoneHash: fingerprintPhone('11911112222')!.hash, reason: 'NAO_ME_PERTURBE', createdAt: NOW });
    const phones = parseSuppressionImportBody('telefone;nome\n(11) 98888-7777;Maria\n+55 11 98888-7777;Maria de novo\n11911112222;João\n123;inválido\n\n21 3333-4444;Fixo')!;
    expect(phones).toEqual(['(11) 98888-7777', '+55 11 98888-7777', '11911112222', '123', '21 3333-4444']);
    const result = await importSuppressions({ tenantId: 't1', phones, reason: 'NAO_ME_PERTURBE', source: 'naomeperturbe 2026-11' });
    expect(result).toEqual({ imported: 2, duplicates: 2, invalid: 1 });
    expect(parseSuppressionImportBody(['11988887777', 5511977776666])).toEqual(['11988887777', '5511977776666']);
    expect(parseSuppressionImportBody({ phones: ['1'] })).toEqual(['1']);
    expect(parseSuppressionImportBody({ foo: 1 })).toBeNull();
  });
});

describe('opt-out recebido revoga também o legítimo interesse', () => {
  it('"SAIR" pelo WhatsApp revoga o registro de legítimo interesse do contato, além do consentimento', async () => {
    const db = seed();
    db.consents.push({
      id: 'li-1',
      tenantId: 't1',
      contactId: 'c1',
      legalBasis: 'LEGITIMATE_INTEREST',
      sourceType: 'PARTNER',
      consentVersion: 'margens:legitimate-interest:v1',
      recordedById: null,
      phoneHash: fingerprintPhone('+5511988887777')!.hash,
      revokedAt: null,
      createdAt: new Date(NOW.getTime() - HOUR),
    });
    await handleInboundOptOut({
      tenantId: 't1',
      ticketId: 'ticket-1',
      contactId: 'c1',
      instanceId: 'i1',
      phone: '+5511988887777',
      messageId: 'm-1',
      text: 'SAIR',
      sendMessage: vi.fn(async () => ({})),
      loadSettings: async () => parseOutreachSettings(db.tenants[0]!.settings),
    });
    expect(db.consents.map((row) => [row.legalBasis, row.revokedAt])).toEqual([
      ['CONSENT', NOW],
      ['LEGITIMATE_INTEREST', NOW],
    ]);
  });
});

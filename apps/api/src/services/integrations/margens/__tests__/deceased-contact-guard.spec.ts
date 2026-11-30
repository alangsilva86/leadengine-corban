import { beforeEach, describe, expect, it } from 'vitest';
import { applyBulkContactsAction, mergeContacts, setPrismaClient, updateContact } from '@ticketz/storage';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from './fake-prisma';
import { NOW } from './fixtures';

/**
 * Óbito informado pela integração: o bloqueio do contato não pode ser desfeito pela interface (PATCH do contato e
 * ação em lote passam pelo repositório de contatos), e a mesclagem de contatos leva vínculos e a marca de óbito.
 */

type Row = Record<string, unknown>;

let db: FakeDb;
let prisma: FakePrisma;

const addContact = (data: Row): Row => {
  const row = {
    id: `contact-${db.contacts.length + 1}`,
    tenantId: 't1',
    fullName: 'Pessoa Sintética',
    displayName: 'Pessoa Sintética',
    primaryPhone: null,
    primaryEmail: null,
    document: null,
    avatar: null,
    status: 'ACTIVE',
    isBlocked: false,
    deceasedAt: null,
    notes: null,
    customFields: {},
    lastInteractionAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    tags: [],
    ...data,
  };
  db.contacts.push(row);
  return row;
};

beforeEach(() => {
  db = createFakeDb();
  prisma = createFakePrisma(db);
  setPrismaClient(prisma as never);
});

describe('contato com óbito registrado', () => {
  it('PATCH com isBlocked=false é recusado (409 CONTACT_DECEASED) e nada muda', async () => {
    const deceased = addContact({ isBlocked: true, deceasedAt: NOW });

    await expect(updateContact({ tenantId: 't1', contactId: deceased.id as string, payload: { isBlocked: false } })).rejects.toMatchObject({
      name: 'ConflictError',
      details: { code: 'CONTACT_DECEASED' },
    });
    expect(deceased.isBlocked).toBe(true);

    // Outras edições do contato continuam permitidas, e contato sem óbito pode ser desbloqueado normalmente.
    await expect(updateContact({ tenantId: 't1', contactId: deceased.id as string, payload: { notes: 'obs' } })).resolves.toMatchObject({ isBlocked: true, notes: 'obs' });
    const blocked = addContact({ isBlocked: true });
    await expect(updateContact({ tenantId: 't1', contactId: blocked.id as string, payload: { isBlocked: false } })).resolves.toMatchObject({ isBlocked: false });
  });

  it('desbloqueio em lote não desbloqueia quem tem óbito registrado', async () => {
    const deceased = addContact({ isBlocked: true, deceasedAt: NOW });
    const blocked = addContact({ isBlocked: true });

    const result = await applyBulkContactsAction({ tenantId: 't1', contactIds: [deceased.id as string, blocked.id as string], block: false });

    expect(result.map((contact) => [contact.id, contact.isBlocked])).toEqual([
      [deceased.id, true],
      [blocked.id, false],
    ]);
  });

  it('mesclar contatos leva os vínculos para o destino e preserva a marca de óbito', async () => {
    const target = addContact({});
    const source = addContact({ isBlocked: true, deceasedAt: NOW });
    db.vinculos.push({ id: 'v1', tenantId: 't1', contactId: source.id, source: 'margens', externalId: 'vin_001' });

    const merged = await mergeContacts({ tenantId: 't1', targetId: target.id as string, sourceIds: [source.id as string], preserve: {} });

    expect(merged).toMatchObject({ id: target.id, isBlocked: true });
    expect(db.vinculos).toEqual([expect.objectContaining({ id: 'v1', contactId: target.id })]);
    expect(target.deceasedAt).toEqual(NOW);
    expect(db.contacts.map((row) => row.id)).toEqual([target.id]);
  });
});

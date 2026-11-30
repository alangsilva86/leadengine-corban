import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Correção do inbound: quando alguém responde no WhatsApp, o pipeline não pode gravar em `Contact.document` um valor
 * derivado do telefone, muito menos por cima de um documento que já estava lá. O valor de fallback continua
 * servindo para reencontrar o contato (e para a atribuição de campanha, que não passa por aqui).
 */

const prismaMock = vi.hoisted(() => {
  const mock = {
    contact: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
    contactPhone: { upsert: vi.fn(), updateMany: vi.fn() },
    tag: { findMany: vi.fn(), create: vi.fn() },
    contactTag: { deleteMany: vi.fn(), upsert: vi.fn() },
    $transaction: vi.fn(),
  };
  mock.$transaction.mockImplementation(async (fn: (tx: typeof mock) => unknown) => fn(mock));
  return mock;
});

vi.mock('../../../../lib/prisma', () => ({ prisma: prismaMock }));

import { readProvidedDocument, sanitizeDocument } from '../identifiers';
import { ensureContact } from '../inbound-lead/contact-service';

const PHONE = '+5562991110001';
const PHONE_DIGITS = '5562991110001';
/** Documento sintético (11 dígitos, não é CPF válido). */
const STORED_DOCUMENT = '00011122233';

const existingContact = (overrides: Record<string, unknown> = {}) => ({
  id: 'contact-1',
  tenantId: 't1',
  fullName: 'Pessoa Sintética',
  displayName: 'Pessoa Sintética',
  primaryPhone: PHONE,
  document: STORED_DOCUMENT,
  customFields: {},
  tags: [],
  phones: [],
  ...overrides,
});

const updateData = () => prismaMock.contact.update.mock.calls[0]![0].data as Record<string, unknown>;
const createData = () => prismaMock.contact.create.mock.calls[0]![0].data as Record<string, unknown>;

beforeEach(() => {
  for (const model of [prismaMock.contact, prismaMock.contactPhone, prismaMock.tag, prismaMock.contactTag]) {
    for (const fn of Object.values(model)) fn.mockReset();
  }
  prismaMock.tag.findMany.mockResolvedValue([]);
  prismaMock.tag.create.mockImplementation(async ({ data }: { data: { name: string } }) => ({ id: `tag-${data.name}`, name: data.name }));
  prismaMock.contact.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: object }) => ({ ...existingContact(), ...data, id: where.id }));
  prismaMock.contact.create.mockImplementation(async ({ data }: { data: object }) => ({ ...existingContact({ document: null }), ...data, id: 'contact-new' }));
});

describe('ensureContact: documento do contato na resposta pelo WhatsApp', () => {
  it('o pipeline separa o documento informado do fallback derivado do telefone', () => {
    // Sem documento no evento, o fallback são os dígitos do telefone — e NÃO é um documento informado.
    expect(sanitizeDocument(undefined, [PHONE])).toBe(PHONE_DIGITS);
    expect(readProvidedDocument(undefined)).toBeNull();
    expect(readProvidedDocument('')).toBeNull();
    expect(readProvidedDocument('abc')).toBeNull();
    expect(readProvidedDocument('000.111.222-33')).toBe(STORED_DOCUMENT);
    expect(sanitizeDocument('000.111.222-33', [PHONE])).toBe(STORED_DOCUMENT);
  });

  it('não sobrescreve um documento existente com o valor de fallback', async () => {
    prismaMock.contact.findFirst.mockResolvedValue(existingContact());

    await ensureContact('t1', { phone: PHONE, name: 'Pessoa Sintética', document: null, fallbackDocument: PHONE_DIGITS });

    expect(prismaMock.contact.update).toHaveBeenCalledTimes(1);
    expect(updateData()).not.toHaveProperty('document');
    expect(updateData()).toMatchObject({ primaryPhone: PHONE });
    expect(prismaMock.contact.create).not.toHaveBeenCalled();
  });

  it('contato sem documento (ex.: criado pela integração Margens) continua sem documento depois da resposta', async () => {
    prismaMock.contact.findFirst.mockResolvedValue(existingContact({ document: null }));

    await ensureContact('t1', { phone: PHONE, name: 'Pessoa Sintética', document: null, fallbackDocument: PHONE_DIGITS });

    expect(updateData()).not.toHaveProperty('document');
  });

  it('contato novo com telefone não recebe o telefone como documento', async () => {
    prismaMock.contact.findFirst.mockResolvedValue(null);

    await ensureContact('t1', { phone: PHONE, name: 'Pessoa Nova', document: null, fallbackDocument: PHONE_DIGITS });

    expect(prismaMock.contact.create).toHaveBeenCalledTimes(1);
    expect(createData()).not.toHaveProperty('document');
    expect(createData()).toMatchObject({ primaryPhone: PHONE, fullName: 'Pessoa Nova' });
  });

  it('o fallback continua servindo para reencontrar o contato (dedupe), inclusive os gravados antes da correção', async () => {
    prismaMock.contact.findFirst.mockResolvedValue(existingContact({ document: PHONE_DIGITS }));

    await ensureContact('t1', { phone: PHONE, document: null, fallbackDocument: PHONE_DIGITS });

    expect(prismaMock.contact.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 't1',
          OR: [{ primaryPhone: PHONE }, { phones: { some: { phoneNumber: PHONE } } }, { document: PHONE_DIGITS }],
        },
      })
    );
    expect(prismaMock.contact.create).not.toHaveBeenCalled();
    expect(updateData()).not.toHaveProperty('document');
  });

  it('contato sem telefone e sem documento guarda o identificador de fallback (única chave para não duplicar)', async () => {
    prismaMock.contact.findFirst.mockResolvedValue(null);
    await ensureContact('t1', { phone: null, name: 'Contato sem número', document: null, fallbackDocument: 'instancia-1:conversa-9' });
    expect(createData()).toMatchObject({ document: 'instancia-1:conversa-9' });
    expect(createData()).not.toHaveProperty('primaryPhone');

    // Na mensagem seguinte ele é reencontrado por esse identificador e nada é regravado por cima de um documento real.
    prismaMock.contact.findFirst.mockResolvedValue(existingContact({ primaryPhone: null, document: STORED_DOCUMENT }));
    await ensureContact('t1', { phone: null, document: null, fallbackDocument: 'instancia-1:conversa-9' });
    expect(updateData()).not.toHaveProperty('document');
  });

  it('documento informado pelo próprio evento continua sendo gravado', async () => {
    prismaMock.contact.findFirst.mockResolvedValue(existingContact({ document: null }));
    await ensureContact('t1', { phone: PHONE, document: STORED_DOCUMENT, fallbackDocument: null });
    expect(updateData()).toMatchObject({ document: STORED_DOCUMENT });

    prismaMock.contact.findFirst.mockResolvedValue(null);
    await ensureContact('t1', { phone: PHONE, document: STORED_DOCUMENT });
    expect(createData()).toMatchObject({ document: STORED_DOCUMENT });
  });
});

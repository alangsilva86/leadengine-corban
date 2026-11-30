import type { Prisma, SuppressionEntry, SuppressionReason } from '@prisma/client';

import { prisma } from '../../lib/prisma';
import { recordOutreachEvent } from './events';
import { fingerprintPhone, hashPhoneDigits, isNationalCarrierFormat, toCanonicalPhoneDigits } from './phone-hash';

export const SUPPRESSION_REASONS = [
  'OPT_OUT',
  'NAO_ME_PERTURBE',
  'STATE_LIST',
  'MANUAL',
  'INVALID_NUMBER',
  'COMPLAINT',
  'DECEASED',
] as const satisfies readonly SuppressionReason[];

/**
 * Motivos que um usuário pode registrar à mão (POST /api/outreach/suppressions). DECEASED fica de fora: só entra
 * por integração (Margens, `vinculo.suppressed`), junto com o bloqueio do contato, e não sai mais.
 */
export const MANUAL_SUPPRESSION_REASONS = [
  'OPT_OUT',
  'NAO_ME_PERTURBE',
  'STATE_LIST',
  'MANUAL',
  'INVALID_NUMBER',
  'COMPLAINT',
] as const satisfies readonly SuppressionReason[];

/** Motivos aceitos na importação em lote (listas externas e bloqueio manual). */
export const IMPORTABLE_SUPPRESSION_REASONS = ['NAO_ME_PERTURBE', 'STATE_LIST', 'MANUAL'] as const satisfies readonly SuppressionReason[];

/**
 * Só estes podem ser removidos pela API; opt-out sai apenas com um novo consentimento explícito e DECEASED (óbito
 * informado por integração) não sai de forma nenhuma.
 */
export const REMOVABLE_SUPPRESSION_REASONS = new Set<SuppressionReason>(['MANUAL', 'INVALID_NUMBER']);

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

export const isActiveSuppression = (entry: Pick<SuppressionEntry, 'expiresAt'>, now: Date): boolean =>
  !entry.expiresAt || entry.expiresAt.getTime() > now.getTime();

/** Entradas vigentes para um hash de telefone (todas as instâncias do tenant). */
export const findActiveSuppressionsByHash = async (
  tenantId: string,
  phoneHash: string,
  now: Date
): Promise<SuppressionEntry[]> => {
  const entries = await prisma.suppressionEntry.findMany({
    where: { tenantId, phoneHash },
    orderBy: { createdAt: 'desc' },
  });
  return (entries ?? []).filter((entry) => isActiveSuppression(entry, now));
};

export const findActiveSuppressionsForPhone = async (
  tenantId: string,
  phone: string | null | undefined,
  now: Date
): Promise<SuppressionEntry[]> => {
  const fingerprint = fingerprintPhone(phone);
  return fingerprint ? findActiveSuppressionsByHash(tenantId, fingerprint.hash, now) : [];
};

export type AddSuppressionInput = {
  tenantId: string;
  phone: string;
  reason: SuppressionReason;
  source?: string | null;
  createdById?: string | null;
  expiresAt?: Date | null;
  contactId?: string | null;
  instanceId?: string | null;
};

export type AddSuppressionResult = { entry: SuppressionEntry; created: boolean };

/** Cliente Prisma ou transação: quem aplica a supressão dentro de uma transação passa o `tx`. */
export type SuppressionWriter = Pick<Prisma.TransactionClient, 'suppressionEntry' | 'outreachEvent'>;

/**
 * Inclui o telefone na lista (idempotente por tenant + hash + motivo). Grava SUPPRESSION_ADDED só quando cria.
 * Devolve `null` quando o telefone não pode ser normalizado.
 */
export const addSuppression = async (
  input: AddSuppressionInput,
  client: SuppressionWriter = prisma
): Promise<AddSuppressionResult | null> => {
  const fingerprint = fingerprintPhone(input.phone);
  if (!fingerprint) {
    return null;
  }
  const where = {
    tenantId_phoneHash_reason: { tenantId: input.tenantId, phoneHash: fingerprint.hash, reason: input.reason },
  } satisfies Prisma.SuppressionEntryWhereUniqueInput;

  const existing = await client.suppressionEntry.findUnique({ where });
  if (existing) {
    return { entry: existing, created: false };
  }

  let entry: SuppressionEntry;
  try {
    entry = await client.suppressionEntry.create({
      data: {
        tenantId: input.tenantId,
        phoneHash: fingerprint.hash,
        phoneLast4: fingerprint.last4,
        reason: input.reason,
        source: input.source ?? null,
        createdById: input.createdById ?? null,
        expiresAt: input.expiresAt ?? null,
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const raced = await client.suppressionEntry.findUnique({ where });
      if (raced) {
        return { entry: raced, created: false };
      }
    }
    throw error;
  }

  await recordOutreachEvent(
    {
      tenantId: input.tenantId,
      type: 'SUPPRESSION_ADDED',
      code: input.reason,
      contactId: input.contactId ?? null,
      instanceId: input.instanceId ?? null,
      details: { suppressionId: entry.id, phoneLast4: entry.phoneLast4, source: entry.source },
    },
    client
  );

  return { entry, created: true };
};

/** Remove as entradas de um motivo para o telefone (ex.: OPT_OUT ao registrar novo consentimento). */
export const removeSuppressionsByReason = async ({
  tenantId,
  phone,
  reason,
  contactId,
  cause,
  removedById,
  details,
}: {
  tenantId: string;
  phone: string | null | undefined;
  reason: SuppressionReason;
  contactId?: string | null;
  cause: string;
  removedById?: string | null;
  details?: Record<string, unknown>;
}): Promise<number> => {
  const fingerprint = fingerprintPhone(phone);
  if (!fingerprint) {
    return 0;
  }
  const result = await prisma.suppressionEntry.deleteMany({
    where: { tenantId, phoneHash: fingerprint.hash, reason },
  });
  if (result.count > 0) {
    await recordOutreachEvent({
      tenantId,
      type: 'SUPPRESSION_REMOVED',
      code: reason,
      contactId: contactId ?? null,
      details: { ...details, cause, phoneLast4: fingerprint.last4, removedById: removedById ?? null, count: result.count },
    });
  }
  return result.count;
};

export type ImportSuppressionsResult = { imported: number; duplicates: number; invalid: number };

const IMPORT_CHUNK_SIZE = 1_000;

/** Importação em lote: normaliza, deduplica (no arquivo e no banco) e insere com skipDuplicates. */
export const importSuppressions = async ({
  tenantId,
  phones,
  reason,
  source,
  createdById,
}: {
  tenantId: string;
  phones: readonly string[];
  reason: SuppressionReason;
  source: string;
  createdById?: string | null;
}): Promise<ImportSuppressionsResult> => {
  let invalid = 0;
  const unique = new Map<string, string>();
  for (const phone of phones) {
    const digits = toCanonicalPhoneDigits(phone);
    if (!digits) {
      invalid += 1;
      continue;
    }
    unique.set(hashPhoneDigits(digits), digits.slice(-4));
  }

  let imported = 0;
  const entries = [...unique.entries()];
  for (let index = 0; index < entries.length; index += IMPORT_CHUNK_SIZE) {
    const chunk = entries.slice(index, index + IMPORT_CHUNK_SIZE);
    const result = await prisma.suppressionEntry.createMany({
      data: chunk.map(([phoneHash, phoneLast4]) => ({
        tenantId,
        phoneHash,
        phoneLast4,
        reason,
        source,
        createdById: createdById ?? null,
      })),
      skipDuplicates: true,
    });
    imported += result.count;
  }

  const duplicates = phones.length - invalid - imported;

  if (imported > 0) {
    await recordOutreachEvent({
      tenantId,
      type: 'SUPPRESSION_ADDED',
      code: reason,
      details: { bulk: true, imported, duplicates, invalid, source, createdById: createdById ?? null },
    });
  }

  return { imported, duplicates, invalid };
};

const PHONE_HEADER_PATTERN = /^(telefone|phone|celular|numero|fone)\b/;

const normalizeHeaderCell = (cell: string): string =>
  cell
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .trim();

const DATE_LIKE = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2})([ T].*)?$/;
const CPF_LIKE = /^\d{3}\.\d{3}\.\d{3}-\d{2}$/;
const CNPJ_LIKE = /^\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}$/;
const PHONE_CHARS = /^[+\d\s().-]+$/;

/**
 * Célula com cara de telefone brasileiro: só caracteres de telefone, não é data nem CPF/CNPJ formatado e, sem o
 * prefixo (+55, 0055, 0 de tronco ou 0 + código de operadora, inclusive "0xx"), tem DDD válido (11–99) + assinante
 * de 9 dígitos começando com 9 ou de 8 dígitos (fixo 2–5 ou celular antigo 6–9).
 */
export const looksLikeBrazilianPhone = (cell: string): boolean => {
  const value = cell.trim().replace(/^(\(?\s*0)\s*x\s*x/i, '$1');
  if (!value || !PHONE_CHARS.test(value) || DATE_LIKE.test(value) || CPF_LIKE.test(value) || CNPJ_LIKE.test(value)) {
    return false;
  }
  let digits = value.replace(/\D+/g, '');
  if (!value.startsWith('+') && isNationalCarrierFormat(digits)) {
    // Mesma regra (e mesma recusa na dúvida) da canonização do hash.
    return toCanonicalPhoneDigits(value) !== null;
  }
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) digits = digits.slice(2);
  if (digits.length !== 10 && digits.length !== 11) return false;
  const ddd = Number(digits.slice(0, 2));
  if (ddd < 11 || digits.charAt(1) === '0') return false;
  const subscriber = digits.slice(2);
  return subscriber.length === 9 ? subscriber.startsWith('9') : /^[2-9]/.test(subscriber);
};

const splitCells = (line: string): string[] => line.split(/[;,\t]/).map((cell) => cell.trim().replace(/^"|"$/g, '').trim());

/**
 * Extrai telefones do corpo da importação.
 *   * Texto/CSV com cabeçalho: usa a coluna chamada telefone/phone/celular/numero/fone (sem acento/caixa).
 *   * Sem cabeçalho reconhecido: só aceita células com cara de telefone brasileiro (datas e CPF/CNPJ ficam de fora);
 *     linha com mais de um candidato é contada como inválida em vez de chutar.
 *   * JSON: array de strings/números ou `{ phones: [...] }`.
 * Linhas inválidas entram como "" para serem contadas em `invalid`.
 */
export const parseSuppressionImportBody = (body: unknown): string[] | null => {
  if (typeof body === 'string') {
    const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const phones: string[] = [];
    let phoneColumn: number | null = null;
    lines.forEach((line, index) => {
      const cells = splitCells(line);
      if (index === 0) {
        const headerIndex = cells.findIndex((cell) => PHONE_HEADER_PATTERN.test(normalizeHeaderCell(cell)));
        if (headerIndex >= 0) {
          phoneColumn = headerIndex;
          return;
        }
        if (!/\d/.test(line)) return; // cabeçalho sem coluna reconhecida
      }
      if (phoneColumn !== null) {
        phones.push(cells[phoneColumn] ?? '');
        return;
      }
      const candidates = cells.filter(looksLikeBrazilianPhone);
      phones.push(candidates.length === 1 ? (candidates[0] as string) : '');
    });
    return phones;
  }
  const list = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { phones?: unknown }).phones)
      ? ((body as { phones: unknown[] }).phones)
      : null;
  if (!list) {
    return null;
  }
  return list.map((value) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''));
};

export const serializeSuppression = (entry: SuppressionEntry) => ({
  id: entry.id,
  reason: entry.reason,
  phoneLast4: entry.phoneLast4,
  source: entry.source,
  createdById: entry.createdById,
  createdAt: entry.createdAt.toISOString(),
  expiresAt: entry.expiresAt ? entry.expiresAt.toISOString() : null,
});

/** Auditoria da remoção de uma entrada específica (DELETE /api/outreach/suppressions/:id). */
export const recordSuppressionRemoval = async ({
  tenantId,
  entry,
  removedById,
  cause,
}: {
  tenantId: string;
  entry: SuppressionEntry;
  removedById: string | null;
  cause: string;
}): Promise<void> => {
  await recordOutreachEvent({
    tenantId,
    type: 'SUPPRESSION_REMOVED',
    code: entry.reason,
    details: { cause, suppressionId: entry.id, phoneLast4: entry.phoneLast4, removedById },
  });
};

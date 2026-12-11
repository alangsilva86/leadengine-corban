import type { Prisma } from '@prisma/client';
import { z } from 'zod';

import { prisma } from '../../../lib/prisma';
import { ACTIVE_CONSENT_SCAN, pickFirstContactConsent, pickFirstContactLegitimateInterest, isIntegrationLegitimateInterest } from '../../outreach/consent';
import { fingerprintPhone } from '../../outreach/phone-hash';
import { loadOutreachSettings } from '../../outreach/settings';
import { isActiveSuppression, looksLikeBrazilianPhone } from '../../outreach/suppression';
import { expireContactChannelsIfDue } from '../margens/contact-expiry';
import { HandledError } from '../../../utils/http-validation';
import { extensoName, moneyVariables, parseReais, reaisPorExtenso } from './extenso';

/**
 * Público de uma campanha de ligação: planilha enviada pelo usuário ou leads do LeadEngine.
 *
 * As duas origens passam pelas mesmas proteções do WhatsApp que valem para ligação (docs/outreach-guardrails.md):
 * lista de supressão (opt-out, Não Me Perturbe, listas estaduais, manual) para qualquer telefone; e, para leads do
 * CRM, contato bloqueado ou falecido, vencimento do dado do Margens (checagem 0), base legal do telefone principal
 * (checagem 3) e beneficiário do INSS (checagem 4). Para a planilha, a base legal é responsabilidade de quem a envia.
 */

export const MAX_AUDIENCE = 20_000;
const DAY_MS = 86_400_000;
const RESERVED = new Set(['phone', 'timezone']);
export const TIME_ZONE = 'America/Sao_Paulo';

export type ExclusionReason =
  | 'NO_PHONE' | 'INVALID_PHONE' | 'DUPLICATE' | 'OPT_OUT' | 'SUPPRESSED'
  | 'BLOCKED' | 'DECEASED' | 'DATA_EXPIRED' | 'NO_LEGAL_BASIS' | 'INSS_RESTRICTED';

export type AudienceContact = { phone: string; variables: Record<string, string> };

export type AudienceResult = {
  contacts: AudienceContact[];
  counts: { total: number; eligible: number; excluded: Partial<Record<ExclusionReason, number>> };
  variables: string[];
  /** Variáveis criadas pelo LeadEngine (valor por extenso): o roteiro pode não usar, e tudo bem. */
  derived: string[];
};

const variableName = z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,49}$/, 'Use só letras, números e _ no nome da variável.')
  .refine((name) => !RESERVED.has(name.toLowerCase()), 'Os nomes phone e timezone são reservados.');

export const audienceSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('rows'),
    phoneColumn: z.string().min(1).max(200),
    variables: z.array(z.object({ column: z.string().min(1).max(200), name: variableName })).max(30)
      .refine((items) => new Set(items.map((item) => item.name.toLowerCase())).size === items.length, 'Há variáveis com o mesmo nome.'),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).min(1).max(MAX_AUDIENCE),
  }),
  z.object({
    type: z.literal('crm'),
    stages: z.array(z.enum(['novo', 'contato', 'qualificacao', 'proposta', 'documentacao', 'averbacao', 'liquidacao', 'ganho', 'perdido', 'reciclar'])).max(10).optional(),
    tags: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    convenios: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  }),
]);
export type AudienceSource = z.infer<typeof audienceSourceSchema>;

const CRM_VARIABLES = ['first_name', 'nome', 'convenio', 'matricula', 'saque', 'saque_extenso', 'margem', 'margem_extenso'];

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const cents = (value: number | null | undefined) => (typeof value === 'number' ? brl.format(value / 100).replace(/\u00a0/g, ' ') : '');
const centsInWords = (value: number | null | undefined) => (typeof value === 'number' && value >= 0 ? reaisPorExtenso(value) : '');
const firstName = (fullName: string) => {
  const word = fullName.trim().split(/\s+/)[0] ?? '';
  return word ? word.charAt(0).toLocaleUpperCase('pt-BR') + word.slice(1).toLocaleLowerCase('pt-BR') : '';
};

type Accumulator = {
  excluded: Partial<Record<ExclusionReason, number>>;
  seen: Set<string>;
  candidates: Array<AudienceContact & { hash: string }>;
};

const exclude = (acc: Accumulator, reason: ExclusionReason) => {
  acc.excluded[reason] = (acc.excluded[reason] ?? 0) + 1;
};

/** Telefone canônico (55 + DDD + número) ou o motivo da recusa; repetidos contam uma vez. */
function admitPhone(acc: Accumulator, raw: string | null | undefined, variables: Record<string, string>) {
  if (!raw || !String(raw).trim()) return exclude(acc, 'NO_PHONE');
  const fingerprint = looksLikeBrazilianPhone(String(raw)) ? fingerprintPhone(String(raw)) : null;
  if (!fingerprint || !fingerprint.digits.startsWith('55')) return exclude(acc, 'INVALID_PHONE');
  if (acc.seen.has(fingerprint.hash)) return exclude(acc, 'DUPLICATE');
  acc.seen.add(fingerprint.hash);
  acc.candidates.push({ phone: fingerprint.digits, hash: fingerprint.hash, variables });
}

/** Retira os telefones da lista de supressão vigente (consulta em lotes). */
async function withoutSuppressed(tenantId: string, acc: Accumulator, now: Date): Promise<AudienceContact[]> {
  const reasons = new Map<string, string>();
  const hashes = acc.candidates.map((candidate) => candidate.hash);
  for (let index = 0; index < hashes.length; index += 1_000) {
    const entries = await prisma.suppressionEntry.findMany({
      where: { tenantId, phoneHash: { in: hashes.slice(index, index + 1_000) } },
      select: { phoneHash: true, reason: true, expiresAt: true },
    });
    for (const entry of entries ?? []) {
      if (!isActiveSuppression(entry, now)) continue;
      if (entry.reason === 'OPT_OUT' || !reasons.has(entry.phoneHash)) reasons.set(entry.phoneHash, entry.reason);
    }
  }
  const contacts: AudienceContact[] = [];
  for (const { hash, ...contact } of acc.candidates) {
    const reason = reasons.get(hash);
    if (reason) exclude(acc, reason === 'OPT_OUT' ? 'OPT_OUT' : 'SUPPRESSED');
    else contacts.push(contact);
  }
  return contacts;
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim().slice(0, 500);
}

async function fromRows(tenantId: string, source: Extract<AudienceSource, { type: 'rows' }>, now: Date): Promise<AudienceResult> {
  const acc: Accumulator = { excluded: {}, seen: new Set(), candidates: [] };
  const names = source.variables.map((variable) => variable.name);
  const table = source.rows.map((row) => Object.fromEntries(source.variables.map(({ column, name }) => [name, cell(row[column])])));
  // Coluna de dinheiro ganha a versão por extenso (`saque` → `saque_extenso`), a não ser que a planilha já tenha uma.
  const taken = new Set(names.map((name) => name.toLowerCase()));
  const money = moneyVariables(names, table).filter((name) => !taken.has(extensoName(name).toLowerCase()));
  source.rows.forEach((row, index) => {
    const variables = table[index]!;
    for (const name of money) {
      const amount = variables[name] ? parseReais(variables[name], { plainNumbers: true }) : null;
      variables[extensoName(name)] = amount === null ? '' : reaisPorExtenso(amount);
    }
    admitPhone(acc, cell(row[source.phoneColumn]), variables);
  });
  const contacts = await withoutSuppressed(tenantId, acc, now);
  return {
    contacts,
    counts: { total: source.rows.length, eligible: contacts.length, excluded: acc.excluded },
    variables: [...names, ...money.map(extensoName)],
    derived: money.map(extensoName),
  };
}

const crmSelect = {
  id: true, fullName: true, firstName: true, primaryPhone: true, isBlocked: true, deceasedAt: true,
  isInssBeneficiary: true, inssBenefitGrantedAt: true,
  vinculos: {
    where: { suppressedAt: null },
    orderBy: { observedAt: 'desc' },
    take: 5,
    select: {
      convenioName: true, matricula: true, contactsExpiresAt: true, contactsExpiredAt: true,
      margins: { select: { product: true, availableCents: true } },
    },
  },
} satisfies Prisma.ContactSelect;

async function fromCrm(tenantId: string, source: Extract<AudienceSource, { type: 'crm' }>, now: Date): Promise<AudienceResult> {
  const convenios = source.convenios?.map((name) => name.toLocaleLowerCase('pt-BR'));
  const where: Prisma.ContactWhereInput = {
    tenantId,
    status: 'ACTIVE',
    ...(source.stages?.length ? { leads: { some: { stage: { in: source.stages } } } } : {}),
    ...(source.tags?.length ? { tags: { some: { tag: { name: { in: source.tags, mode: 'insensitive' } } } } } : {}),
    ...(source.convenios?.length
      ? { vinculos: { some: { OR: source.convenios.map((name) => ({ convenioName: { contains: name, mode: 'insensitive' as const } })) } } }
      : {}),
  };
  let rows = await prisma.contact.findMany({ where, select: crmSelect, orderBy: { createdAt: 'asc' }, take: MAX_AUDIENCE + 1 });
  if (rows.length > MAX_AUDIENCE) {
    throw new HandledError({
      status: 422, code: 'VOX_AUDIENCE_TOO_LARGE',
      message: `O filtro encontrou mais de ${MAX_AUDIENCE.toLocaleString('pt-BR')} contatos. Refine o filtro.`,
    });
  }

  // Checagem 0: aplica agora o vencimento devido do dado do Margens (o mesmo que a rotina periódica faria).
  const expired = new Set<string>();
  for (const row of rows) {
    if (row.vinculos.some((vinculo) => vinculo.contactsExpiresAt && !vinculo.contactsExpiredAt && vinculo.contactsExpiresAt <= now)) {
      const result = await expireContactChannelsIfDue({ tenantId, contactId: row.id, now });
      if (result.primaryPhoneRemoved) expired.add(row.id);
    }
  }
  if (expired.size) rows = rows.filter((row) => !expired.has(row.id));

  const settings = await loadOutreachSettings(tenantId);
  const legitimateInterestEnabled = settings.legalBasis.legitimateInterest.enabled;
  const consents = new Map<string, Prisma.ContactConsentGetPayload<object>[]>();
  const ids = rows.map((row) => row.id);
  for (let index = 0; index < ids.length; index += 1_000) {
    const records = await prisma.contactConsent.findMany({
      where: { tenantId, contactId: { in: ids.slice(index, index + 1_000) }, revokedAt: null, legalBasis: { in: ['CONSENT', 'LEGITIMATE_INTEREST'] } },
      orderBy: { createdAt: 'desc' },
    });
    for (const record of records ?? []) {
      const list = consents.get(record.contactId) ?? [];
      if (list.length < ACTIVE_CONSENT_SCAN * 2) list.push(record);
      consents.set(record.contactId, list);
    }
  }

  const acc: Accumulator = { excluded: {}, seen: new Set(), candidates: [] };
  for (let index = 0; index < expired.size; index += 1) exclude(acc, 'DATA_EXPIRED');
  for (const row of rows) {
    if (row.deceasedAt) { exclude(acc, 'DECEASED'); continue; }
    if (row.isBlocked) { exclude(acc, 'BLOCKED'); continue; }
    if (!row.primaryPhone) { exclude(acc, 'NO_PHONE'); continue; }

    // Checagem 3: consentimento para o telefone principal ou legítimo interesse do Margens (com a configuração ligada).
    const records = consents.get(row.id) ?? [];
    const { consent } = pickFirstContactConsent(records.filter((record) => record.legalBasis === 'CONSENT'), row.primaryPhone);
    const legitimate = legitimateInterestEnabled
      ? pickFirstContactLegitimateInterest(records.filter((record) => isIntegrationLegitimateInterest(record)), row.primaryPhone).record
      : null;
    if (!consent && !legitimate) { exclude(acc, 'NO_LEGAL_BASIS'); continue; }

    // Checagem 4: INSS só com autorização direta e depois de 180 dias da concessão.
    if (row.isInssBeneficiary) {
      const grantedAt = row.inssBenefitGrantedAt;
      if (!grantedAt || now.getTime() < grantedAt.getTime() + 180 * DAY_MS || consent?.sourceType !== 'DIRECT') {
        exclude(acc, 'INSS_RESTRICTED');
        continue;
      }
    }

    const vinculo = (convenios
      ? row.vinculos.find((item) => convenios.some((name) => item.convenioName.toLocaleLowerCase('pt-BR').includes(name)))
      : undefined) ?? row.vinculos[0];
    const margin = (product: string) => vinculo?.margins.find((item) => item.product === product)?.availableCents ?? null;
    admitPhone(acc, row.primaryPhone, {
      first_name: row.firstName?.trim() || firstName(row.fullName),
      nome: row.fullName.trim(),
      convenio: vinculo?.convenioName ?? '',
      matricula: vinculo?.matricula ?? '',
      saque: cents(margin('BENEFIT_WITHDRAWAL')),
      saque_extenso: centsInWords(margin('BENEFIT_WITHDRAWAL')),
      margem: cents(margin('PAYROLL_LOAN')),
      margem_extenso: centsInWords(margin('PAYROLL_LOAN')),
    });
  }
  const contacts = await withoutSuppressed(tenantId, acc, now);
  return {
    contacts,
    counts: { total: rows.length + expired.size, eligible: contacts.length, excluded: acc.excluded },
    variables: CRM_VARIABLES,
    derived: CRM_VARIABLES.filter((name) => name.endsWith('_extenso')),
  };
}

export function resolveAudience(tenantId: string, source: AudienceSource, now = new Date()): Promise<AudienceResult> {
  return source.type === 'rows' ? fromRows(tenantId, source, now) : fromCrm(tenantId, source, now);
}

/** Até 5 linhas para conferência, com o telefone mascarado. */
export function audienceSample(result: AudienceResult) {
  return result.contacts.slice(0, 5).map((contact) => ({
    phone: `•••• ${contact.phone.slice(-4)}`,
    ...contact.variables,
  }));
}

/** Tabela enviada à Vox (primeira linha = cabeçalho): telefone e uma coluna por variável. O fuso vai no mapeamento. */
export function audienceTable(result: AudienceResult): string[][] {
  return [
    ['phone', ...result.variables],
    ...result.contacts.map((contact) => [contact.phone, ...result.variables.map((name) => contact.variables[name] ?? '')]),
  ];
}

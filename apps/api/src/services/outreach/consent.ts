import type { ContactConsent, ConsentLegalBasis, ConsentSourceType } from '@prisma/client';
import { NotFoundError } from '@ticketz/core';
import { z } from 'zod';

import { prisma } from '../../lib/prisma';
import { OutreachPolicyError } from './errors';
import { findActiveSuppressionsForPhone, removeSuppressionsByReason } from './suppression';
import { fingerprintPhone } from './phone-hash';

/**
 * Base legal e consentimento (LGPD arts. 7º e 8º). Registros somente-inserção: nada é editado; a revogação (opt-out)
 * preenche `revokedAt`. O registro mais recente não revogado é o que vale.
 */

export const CONSENT_LEGAL_BASES = ['CONSENT', 'LEGITIMATE_INTEREST', 'CONTRACT'] as const satisfies readonly ConsentLegalBasis[];
export const CONSENT_SOURCE_TYPES = ['DIRECT', 'PARTNER', 'INBOUND'] as const satisfies readonly ConsentSourceType[];

/** Tolerância para relógio de quem registra: `collectedAt` não pode estar no futuro além disso. */
const COLLECTED_AT_SKEW_MS = 5 * 60 * 1000;

export const CreateConsentSchema = z
  .object({
    legalBasis: z.enum(CONSENT_LEGAL_BASES),
    sourceType: z.enum(CONSENT_SOURCE_TYPES),
    source: z.string().trim().min(1, 'Informe a origem do consentimento.').max(500),
    collectedAt: z.coerce.date({ error: 'Informe a data em que o consentimento foi coletado (ISO 8601).' }),
    consentText: z.string().trim().min(1, 'Informe o texto apresentado e aceito.').max(5_000),
    consentVersion: z.string().trim().min(1).max(100).optional(),
    evidenceUrl: z.url().max(2_000).optional(),
    /**
     * Obrigatório (true) quando o telefone tem OPT_OUT: confirma que o operador sabe que este consentimento revoga o
     * pedido de saída. Sem ele (ou com consentimento coletado antes do opt-out) → 409 CONTACT_OPTED_OUT.
     */
    acknowledgeOptOutReversal: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.collectedAt.getTime() <= Date.now() + COLLECTED_AT_SKEW_MS, {
    message: 'A data de coleta não pode estar no futuro.',
    path: ['collectedAt'],
  });

export type CreateConsentInput = z.infer<typeof CreateConsentSchema>;

type ConsentLike = Pick<ContactConsent, 'legalBasis' | 'source' | 'collectedAt' | 'consentText' | 'revokedAt'>;

/** Checagem 3: consentimento ativo com base legal CONSENT e prova mínima (origem, data, texto). */
export const isValidFirstContactConsent = (consent: ConsentLike | null | undefined): boolean =>
  Boolean(
    consent &&
      !consent.revokedAt &&
      consent.legalBasis === 'CONSENT' &&
      typeof consent.source === 'string' &&
      consent.source.trim().length > 0 &&
      consent.collectedAt instanceof Date &&
      Number.isFinite(consent.collectedAt.getTime()) &&
      typeof consent.consentText === 'string' &&
      consent.consentText.trim().length > 0
  );

/** Registro de consentimento (base CONSENT) mais recente e não revogado. */
export const findActiveConsent = async (tenantId: string, contactId: string): Promise<ContactConsent | null> =>
  prisma.contactConsent.findFirst({
    where: { tenantId, contactId, revokedAt: null, legalBasis: 'CONSENT' },
    orderBy: { createdAt: 'desc' },
  });

export const listConsents = async (tenantId: string, contactId: string): Promise<ContactConsent[]> =>
  prisma.contactConsent.findMany({ where: { tenantId, contactId }, orderBy: { createdAt: 'desc' } });

/** Opt-out = revogação do consentimento (LGPD art. 8º, § 5º, e art. 18, IX). */
export const revokeActiveConsents = async (tenantId: string, contactId: string, at: Date): Promise<number> => {
  const result = await prisma.contactConsent.updateMany({
    where: { tenantId, contactId, revokedAt: null },
    data: { revokedAt: at },
  });
  return result.count;
};

/** Formas comuns em que o mesmo número aparece gravado (com/sem "+", sem DDI, celular antigo sem o nono dígito). */
const phoneVariants = (digits: string): string[] => {
  const variants = new Set<string>([digits, `+${digits}`]);
  if (digits.startsWith('55')) {
    const national = digits.slice(2);
    variants.add(national);
    if (national.length === 11 && national.charAt(2) === '9') {
      const legacy = `55${national.slice(0, 2)}${national.slice(3)}`;
      variants.add(legacy);
      variants.add(`+${legacy}`);
    }
  }
  return [...variants];
};

/**
 * Opt-out registrado pelo telefone (POST /api/outreach/suppressions com OPT_OUT): revoga os consentimentos ativos
 * de todos os contatos do tenant com esse número (principal ou secundário).
 */
export const revokeConsentsForPhone = async (tenantId: string, phone: string, at: Date): Promise<number> => {
  const fingerprint = fingerprintPhone(phone);
  if (!fingerprint) return 0;
  const variants = phoneVariants(fingerprint.digits);
  const [contacts, phones] = await Promise.all([
    prisma.contact.findMany({ where: { tenantId, primaryPhone: { in: variants } }, select: { id: true } }),
    prisma.contactPhone.findMany({ where: { tenantId, phoneNumber: { in: variants } }, select: { contactId: true } }),
  ]);
  const contactIds = [...new Set([...(contacts ?? []).map((row) => row.id), ...(phones ?? []).map((row) => row.contactId)])];
  if (!contactIds.length) return 0;
  const result = await prisma.contactConsent.updateMany({
    where: { tenantId, contactId: { in: contactIds }, revokedAt: null },
    data: { revokedAt: at },
  });
  return result.count;
};

/**
 * Registra um consentimento. Um novo CONSENT explícito é a única forma de sair do OPT_OUT: a supressão OPT_OUT do
 * telefone do contato é removida (SUPPRESSION_REMOVED). Outras listas (Não Me Perturbe, estadual, manual) ficam.
 */
export const recordConsent = async ({
  tenantId,
  contactId,
  input,
  recordedById,
}: {
  tenantId: string;
  contactId: string;
  input: CreateConsentInput;
  recordedById?: string | null;
}): Promise<{ consent: ContactConsent; optOutCleared: number }> => {
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, tenantId },
    select: { id: true, primaryPhone: true },
  });
  if (!contact) {
    throw new NotFoundError('Contact', contactId);
  }

  // Reverter um opt-out exige confirmação explícita E um consentimento coletado depois do pedido de saída.
  const optOut =
    input.legalBasis === 'CONSENT'
      ? (await findActiveSuppressionsForPhone(tenantId, contact.primaryPhone, new Date())).find((entry) => entry.reason === 'OPT_OUT') ?? null
      : null;
  if (optOut) {
    if (input.acknowledgeOptOutReversal !== true) {
      throw new OutreachPolicyError(
        'CONTACT_OPTED_OUT',
        { reason: 'OPT_OUT_REVERSAL_NOT_ACKNOWLEDGED', optedOutAt: optOut.createdAt.toISOString(), requiredField: 'acknowledgeOptOutReversal' },
        'O contato pediu para sair. Para registrar um novo consentimento, confirme que ele revoga o opt-out (acknowledgeOptOutReversal).'
      );
    }
    if (input.collectedAt.getTime() <= optOut.createdAt.getTime()) {
      throw new OutreachPolicyError(
        'CONTACT_OPTED_OUT',
        { reason: 'CONSENT_PREDATES_OPT_OUT', optedOutAt: optOut.createdAt.toISOString() },
        'O novo consentimento precisa ter sido coletado depois do pedido de saída do contato.'
      );
    }
  }

  const consent = await prisma.contactConsent.create({
    data: {
      tenantId,
      contactId,
      legalBasis: input.legalBasis,
      sourceType: input.sourceType,
      source: input.source,
      collectedAt: input.collectedAt,
      consentText: input.consentText,
      consentVersion: input.consentVersion ?? null,
      evidenceUrl: input.evidenceUrl ?? null,
      recordedById: recordedById ?? null,
    },
  });

  let optOutCleared = 0;
  if (optOut) {
    optOutCleared = await removeSuppressionsByReason({
      tenantId,
      phone: contact.primaryPhone,
      reason: 'OPT_OUT',
      contactId,
      cause: 'NEW_CONSENT',
      removedById: recordedById ?? null,
      details: {
        consentId: consent.id,
        consentCollectedAt: consent.collectedAt.toISOString(),
        optedOutAt: optOut.createdAt.toISOString(),
        acknowledgedOptOutReversal: true,
        reversedAt: new Date().toISOString(),
      },
    });
  }

  return { consent, optOutCleared };
};

export const serializeConsent = (consent: ContactConsent) => ({
  id: consent.id,
  contactId: consent.contactId,
  legalBasis: consent.legalBasis,
  sourceType: consent.sourceType,
  source: consent.source,
  collectedAt: consent.collectedAt.toISOString(),
  consentText: consent.consentText,
  consentVersion: consent.consentVersion,
  evidenceUrl: consent.evidenceUrl,
  recordedById: consent.recordedById,
  createdAt: consent.createdAt.toISOString(),
  revokedAt: consent.revokedAt ? consent.revokedAt.toISOString() : null,
  active: !consent.revokedAt,
  validForFirstContact: isValidFirstContactConsent(consent),
});

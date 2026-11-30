import type { ContactConsent, ConsentLegalBasis, ConsentSourceType, Prisma } from '@prisma/client';
import { NotFoundError, ValidationError } from '@ticketz/core';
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

/**
 * O aceite vale para um TELEFONE, não para o contato. Um consentimento com telefone registrado (`phoneHash`) só vale
 * enquanto esse é o telefone principal do contato — é para o principal que o envio sai. Registro sem telefone
 * (anterior a esta regra) continua valendo para o contato, como antes.
 */
export const isConsentForPhone = (consent: Pick<ContactConsent, 'phoneHash'>, primaryPhone: string | null | undefined): boolean =>
  !consent.phoneHash || consent.phoneHash === (fingerprintPhone(primaryPhone)?.hash ?? null);

/** Quantos consentimentos ativos a política examina por contato (do mais novo para o mais antigo). */
export const ACTIVE_CONSENT_SCAN = 20;

/**
 * Entre os consentimentos ativos do contato (do mais novo para o mais antigo), o mais recente que libera o primeiro
 * contato PARA O TELEFONE PRINCIPAL ATUAL. `otherPhone` é um aceite válido que existe, mas foi dado para outro
 * número — serve para explicar a recusa.
 */
export const pickFirstContactConsent = <T extends ConsentLike & Pick<ContactConsent, 'phoneHash'>>(
  consents: readonly T[],
  primaryPhone: string | null | undefined
): { consent: T | null; otherPhone: T | null } => {
  const valid = consents.filter((consent) => isValidFirstContactConsent(consent));
  return {
    consent: valid.find((consent) => isConsentForPhone(consent, primaryPhone)) ?? null,
    otherPhone: valid.find((consent) => !isConsentForPhone(consent, primaryPhone)) ?? null,
  };
};

/* ------------------------------------------------------------------------------------------------
 * Legítimo interesse (leads do Margens)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Marca (`consentVersion`) dos registros de legítimo interesse gravados pela integração com o Margens
 * (services/integrations/margens/legitimate-interest.ts). Só eles contam na checagem 3, e só com a configuração
 * `legalBasis.legitimateInterest` ligada no tenant: o parecer jurídico cobre a abordagem dos leads que chegam do
 * Margens. Um registro LEGITIMATE_INTEREST feito à mão pela rota de consentimentos (sempre com `recordedById`) fica só
 * como documentação.
 */
export const MARGENS_LEGITIMATE_INTEREST_VERSION = 'margens:legitimate-interest:v1';

type LegitimateInterestLike = Pick<
  ContactConsent,
  'legalBasis' | 'sourceType' | 'consentVersion' | 'recordedById' | 'phoneHash' | 'revokedAt'
>;

/** Registro de legítimo interesse gravado pela integração, ativo e preso a um telefone. */
export const isIntegrationLegitimateInterest = (record: LegitimateInterestLike | null | undefined): boolean =>
  Boolean(
    record &&
      !record.revokedAt &&
      record.legalBasis === 'LEGITIMATE_INTEREST' &&
      record.sourceType === 'PARTNER' &&
      record.consentVersion === MARGENS_LEGITIMATE_INTEREST_VERSION &&
      (record.recordedById ?? null) === null &&
      typeof record.phoneHash === 'string' &&
      record.phoneHash.length > 0
  );

/** Filtro Prisma dos registros que `isIntegrationLegitimateInterest` aceita (sem o telefone). */
export const integrationLegitimateInterestWhere = (tenantId: string, contactId: string) =>
  ({
    tenantId,
    contactId,
    revokedAt: null,
    legalBasis: 'LEGITIMATE_INTEREST',
    sourceType: 'PARTNER',
    consentVersion: MARGENS_LEGITIMATE_INTEREST_VERSION,
    recordedById: null,
  }) satisfies Prisma.ContactConsentWhereInput;

/**
 * Mesma regra de telefone do consentimento, sem a exceção dos registros antigos: o registro de legítimo interesse
 * só vale para o telefone para o qual foi gravado, e só enquanto ele é o telefone principal do contato. `otherPhone`
 * = há registro válido, mas para outro número (explica a recusa).
 */
export const pickFirstContactLegitimateInterest = <T extends LegitimateInterestLike>(
  records: readonly T[],
  primaryPhone: string | null | undefined
): { record: T | null; otherPhone: T | null } => {
  const valid = records.filter((record) => isIntegrationLegitimateInterest(record));
  const primaryHash = fingerprintPhone(primaryPhone)?.hash ?? null;
  return {
    record: primaryHash ? valid.find((record) => record.phoneHash === primaryHash) ?? null : null,
    otherPhone: valid.find((record) => record.phoneHash !== primaryHash) ?? null,
  };
};

/** Registros de legítimo interesse da integração ativos do contato, do mais novo para o mais antigo. */
export const listActiveLegitimateInterest = (tenantId: string, contactId: string): Promise<ContactConsent[]> =>
  prisma.contactConsent.findMany({
    where: integrationLegitimateInterestWhere(tenantId, contactId),
    orderBy: { createdAt: 'desc' },
    take: ACTIVE_CONSENT_SCAN,
  });

/** Consentimentos ativos (base CONSENT) do contato, do mais novo para o mais antigo. */
export const listActiveConsents = (tenantId: string, contactId: string): Promise<ContactConsent[]> =>
  prisma.contactConsent.findMany({
    where: { tenantId, contactId, revokedAt: null, legalBasis: 'CONSENT' },
    orderBy: { createdAt: 'desc' },
    take: ACTIVE_CONSENT_SCAN,
  });

/**
 * Consentimento (base CONSENT) mais recente, não revogado e que vale para o telefone principal informado. Sem
 * `primaryPhone`, o telefone é lido do contato.
 */
export const findActiveConsent = async (tenantId: string, contactId: string, primaryPhone?: string | null): Promise<ContactConsent | null> => {
  const phone =
    primaryPhone !== undefined
      ? primaryPhone
      : (await prisma.contact.findFirst({ where: { id: contactId, tenantId }, select: { primaryPhone: true } }))?.primaryPhone ?? null;
  const consents = await listActiveConsents(tenantId, contactId);
  return (consents ?? []).find((consent) => isConsentForPhone(consent, phone)) ?? null;
};

export const listConsents = async (tenantId: string, contactId: string): Promise<ContactConsent[]> =>
  prisma.contactConsent.findMany({ where: { tenantId, contactId }, orderBy: { createdAt: 'desc' } });

/** Cliente Prisma ou transação: quem revoga dentro de uma transação passa o `tx`. */
export type ConsentRevoker = Pick<Prisma.TransactionClient, 'contact' | 'contactPhone' | 'contactConsent'>;

/**
 * Opt-out = revogação do consentimento (LGPD art. 8º, § 5º, e art. 18, IX). Revoga TODAS as bases (consentimento e
 * legítimo interesse): o pedido de saída é oposição ao tratamento, qualquer que seja a base.
 */
export const revokeActiveConsents = async (
  tenantId: string,
  contactId: string,
  at: Date,
  client: Pick<ConsentRevoker, 'contactConsent'> = prisma
): Promise<number> => {
  const result = await client.contactConsent.updateMany({
    where: { tenantId, contactId, revokedAt: null },
    data: { revokedAt: at },
  });
  return result.count;
};

/** Formas comuns em que o mesmo número aparece gravado (com/sem "+", sem DDI, celular antigo sem o nono dígito). */
export const phoneVariants = (digits: string): string[] => {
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
export const revokeConsentsForPhone = async (
  tenantId: string,
  phone: string,
  at: Date,
  client: ConsentRevoker = prisma
): Promise<number> => {
  const fingerprint = fingerprintPhone(phone);
  if (!fingerprint) return 0;
  const variants = phoneVariants(fingerprint.digits);
  const [contacts, phones] = await Promise.all([
    client.contact.findMany({ where: { tenantId, primaryPhone: { in: variants } }, select: { id: true } }),
    client.contactPhone.findMany({ where: { tenantId, phoneNumber: { in: variants } }, select: { contactId: true } }),
  ]);
  const contactIds = [...new Set([...(contacts ?? []).map((row) => row.id), ...(phones ?? []).map((row) => row.contactId)])];
  if (!contactIds.length) return 0;
  const result = await client.contactConsent.updateMany({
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

  // O aceite é dado para um número: o registro guarda o telefone principal do momento. Um aceite (base CONSENT) sem
  // telefone valeria para qualquer número que o contato viesse a ter — por isso não é aceito.
  const phone = fingerprintPhone(contact.primaryPhone);
  if (input.legalBasis === 'CONSENT' && !phone) {
    throw new ValidationError('Cadastre o telefone do contato antes de registrar o consentimento: o aceite vale para um número.', {
      reason: 'CONTACT_PHONE_REQUIRED',
      errors: [{ field: 'contactId', message: 'O contato não tem telefone principal válido.' }],
    });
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
      phoneHash: phone?.hash ?? null,
      phoneLast4: phone?.last4 ?? null,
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

/**
 * `primaryPhone` = telefone principal atual do contato. Com ele, `validForFirstContact` já considera o número: um
 * aceite dado para outro telefone aparece na lista, mas não libera o primeiro contato.
 */
export const serializeConsent = (consent: ContactConsent, primaryPhone?: string | null) => ({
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
  /** 4 últimos dígitos do telefone para o qual o aceite foi dado (`null` em registros antigos, sem telefone). */
  phoneLast4: consent.phoneLast4 ?? null,
  validForCurrentPhone:
    primaryPhone === undefined
      ? null
      : consent.legalBasis === 'LEGITIMATE_INTEREST'
        ? Boolean(consent.phoneHash) && consent.phoneHash === (fingerprintPhone(primaryPhone)?.hash ?? null)
        : isConsentForPhone(consent, primaryPhone),
  /** Só consentimento (base CONSENT). O legítimo interesse depende da configuração do tenant: ver a rota. */
  validForFirstContact: isValidFirstContactConsent(consent) && (primaryPhone === undefined || isConsentForPhone(consent, primaryPhone)),
  /** Registro de legítimo interesse gravado pela integração com o Margens (o único que a checagem 3 aceita). */
  margensLegitimateInterest: isIntegrationLegitimateInterest(consent),
});

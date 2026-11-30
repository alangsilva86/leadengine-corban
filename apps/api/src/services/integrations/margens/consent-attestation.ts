import type { Prisma } from '@prisma/client';

import { fingerprintPhone, toCanonicalPhoneDigits } from '../../outreach/phone-hash';
import { isActiveSuppression } from '../../outreach/suppression';
import { ConsentAttestationSchema, type ParsedConsentAttestation } from './schemas';

type Tx = Prisma.TransactionClient;

/**
 * Consentimento declarado pelo operador no Margens (ConsentAttestation).
 *
 * ESTE é o único ponto em que a integração cria `ContactConsent` com base `CONSENT`. Nada é inferido: sem declaração
 * explícita no evento, ou com declaração inválida, o lead entra sem consentimento. Uma declaração inválida não rejeita
 * o encaminhamento — vira o aviso CONSENT_INVALID. (O registro de legítimo interesse que a integração grava para cada
 * telefone — legitimate-interest.ts — é outra base legal, só vale com a configuração do tenant ligada e nunca vira
 * consentimento.)
 *
 * Aqui o consentimento NUNCA derruba uma supressão (ao contrário de recordConsent, que exige a confirmação explícita
 * de um usuário): telefone na lista de supressão, por qualquer motivo, não recebe consentimento por esta via.
 */

/** Mesma folga de relógio usada no registro manual (services/outreach/consent.ts). */
const COLLECTED_AT_SKEW_MS = 5 * 60 * 1000;

export type ConsentRejection =
  | 'MALFORMED'
  | 'COLLECTED_IN_FUTURE'
  | 'PHONE_NOT_SENT'
  | 'PHONE_NOT_ON_CONTACT'
  | 'PHONE_NOT_PRIMARY'
  | 'PHONE_SUPPRESSED'
  | 'CONTACT_DECEASED'
  | 'VINCULO_SUPPRESSED';

export type ConsentDecision =
  | { status: 'absent' }
  | { status: 'invalid'; reason: ConsentRejection }
  | { status: 'created' | 'already_recorded'; consentId: string };

const CHANNEL_LABEL: Record<ParsedConsentAttestation['channel'], string> = {
  CALL: 'ligação',
  IN_PERSON: 'presencial',
  OTHER: 'outro canal',
};

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** Evidência de origem legível em `ContactConsent.source` (até 500 caracteres): canal, quem declarou, vínculo, evento, telefone. */
export const buildConsentSource = ({
  attestation,
  vinculoExternalId,
  eventId,
  phoneLast4,
}: {
  attestation: ParsedConsentAttestation;
  vinculoExternalId: string;
  eventId: string;
  phoneLast4: string;
}): string =>
  clip(
    [
      `Margens (${CHANNEL_LABEL[attestation.channel]})`,
      `declarado por ${clip(attestation.attestedBy.displayName, 120)} [${clip(attestation.attestedBy.id, 80)}]`,
      `vínculo ${clip(vinculoExternalId, 80)}`,
      `evento ${eventId}`,
      `telefone final ${phoneLast4}`,
    ].join(' · '),
    500
  );

export const applyConsentAttestation = async (
  tx: Tx,
  {
    tenantId,
    contact,
    rawConsent,
    sentPhoneDigits,
    phonesOnContact,
    vinculoExternalId,
    vinculoSuppressed,
    eventId,
    now,
  }: {
    tenantId: string;
    contact: { id: string; primaryPhone: string | null; deceasedAt: Date | null };
    rawConsent: unknown;
    /** Telefones do evento (sem os marcados Não Me Perturbe), em dígitos canônicos. */
    sentPhoneDigits: ReadonlySet<string>;
    /** Telefones do evento que estão de fato neste contato depois de aplicado. */
    phonesOnContact: ReadonlyMap<string, string>;
    vinculoExternalId: string;
    vinculoSuppressed: boolean;
    eventId: string;
    now: Date;
  }
): Promise<ConsentDecision> => {
  if (rawConsent === undefined || rawConsent === null) {
    return { status: 'absent' };
  }
  const parsed = ConsentAttestationSchema.safeParse(rawConsent);
  if (!parsed.success) {
    return { status: 'invalid', reason: 'MALFORMED' };
  }
  const attestation = parsed.data;
  if (attestation.collectedAt.getTime() > now.getTime() + COLLECTED_AT_SKEW_MS) {
    return { status: 'invalid', reason: 'COLLECTED_IN_FUTURE' };
  }
  const fingerprint = fingerprintPhone(attestation.phoneE164);
  if (!fingerprint || !sentPhoneDigits.has(fingerprint.digits)) {
    return { status: 'invalid', reason: 'PHONE_NOT_SENT' };
  }
  if (!phonesOnContact.has(fingerprint.digits)) {
    return { status: 'invalid', reason: 'PHONE_NOT_ON_CONTACT' };
  }
  // O consentimento é gravado por contato e o envio sai para o telefone principal: aceite dado para outro número
  // do contato liberaria o primeiro contato para um telefone que não foi o do aceite.
  if (toCanonicalPhoneDigits(contact.primaryPhone) !== fingerprint.digits) {
    return { status: 'invalid', reason: 'PHONE_NOT_PRIMARY' };
  }
  if (contact.deceasedAt) {
    return { status: 'invalid', reason: 'CONTACT_DECEASED' };
  }
  // Reversão feita no Margens não é propagada: depois de um DO_NOT_CONTACT, só um consentimento registrado no CRM.
  if (vinculoSuppressed) {
    return { status: 'invalid', reason: 'VINCULO_SUPPRESSED' };
  }
  const suppressions = await tx.suppressionEntry.findMany({ where: { tenantId, phoneHash: fingerprint.hash } });
  if ((suppressions ?? []).some((entry) => isActiveSuppression(entry, now))) {
    return { status: 'invalid', reason: 'PHONE_SUPPRESSED' };
  }

  // Reenvio do mesmo aceite (outro evento, mesma declaração) não empilha registros.
  const existing = await tx.contactConsent.findFirst({
    where: {
      tenantId,
      contactId: contact.id,
      revokedAt: null,
      legalBasis: 'CONSENT',
      sourceType: 'DIRECT',
      collectedAt: attestation.collectedAt,
      consentText: attestation.consentText,
      phoneHash: fingerprint.hash,
    },
    select: { id: true },
  });
  if (existing) {
    return { status: 'already_recorded', consentId: existing.id };
  }

  const consent = await tx.contactConsent.create({
    data: {
      tenantId,
      contactId: contact.id,
      legalBasis: 'CONSENT',
      sourceType: 'DIRECT',
      source: buildConsentSource({ attestation, vinculoExternalId, eventId, phoneLast4: fingerprint.last4 }),
      collectedAt: attestation.collectedAt,
      consentText: attestation.consentText,
      consentVersion: null,
      evidenceUrl: null,
      // `recordedById` é id de usuário do LeadEngine; quem declarou (usuário do Margens) fica em `source`.
      recordedById: null,
      // O aceite vale para ESTE telefone: se o principal do contato mudar, o consentimento deixa de liberar o envio.
      phoneHash: fingerprint.hash,
      phoneLast4: fingerprint.last4,
    },
    select: { id: true },
  });
  return { status: 'created', consentId: consent.id };
};

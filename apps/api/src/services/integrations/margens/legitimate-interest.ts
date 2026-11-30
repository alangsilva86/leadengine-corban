import type { Prisma } from '@prisma/client';

import { integrationLegitimateInterestWhere, MARGENS_LEGITIMATE_INTEREST_VERSION } from '../../outreach/consent';
import { fingerprintPhone } from '../../outreach/phone-hash';
import { parseOutreachSettings } from '../../outreach/settings';
import { isActiveSuppression } from '../../outreach/suppression';
import type { IncomingPhone } from './phones';

type Tx = Prisma.TransactionClient;

/**
 * Registro da base legal de legítimo interesse (LGPD art. 7º, IX) para cada lead que chega do Margens.
 *
 * Ao aplicar `vinculo.handoff` e `vinculo.contacts_updated` (com contatos), cada telefone do evento que está no contato,
 * pode receber mensagem e não está suprimido ganha um `ContactConsent` com `legalBasis = LEGITIMATE_INTEREST`,
 * `sourceType = PARTNER` e o telefone (`phoneHash`/`phoneLast4`). O registro documenta a ORIGEM do dado — vínculo
 * externo, convênio, data da leitura da margem, fonte e data do contato, referência do parecer vigente no tenant —,
 * sem nenhum dado pessoal no texto. Ele é gravado sempre; quem decide se vale para o primeiro contato é a política de
 * envio (checagem 3), e só com a configuração `legalBasis.legitimateInterest` ligada no tenant.
 *
 * Nunca grava `CONSENT`: o aceite continua vindo só da declaração do operador (consent-attestation.ts).
 *
 * Idempotente: não cria um segundo registro ativo para o mesmo contato + telefone + origem (integração Margens). A
 * ingestão roda sob o advisory lock por tenant (process-events.ts), então a conferência dentro da transação basta.
 *
 * Quem já se opôs não volta a ter base legal por aqui: contato bloqueado ou com óbito, vínculo com DO_NOT_CONTACT,
 * pedido de saída registrado para o contato (OPT_OUT_RECEIVED), registro revogado (toda revogação vem de um pedido de
 * saída) ou pedido de saída/denúncia em qualquer telefone do contato. Só um consentimento explícito tira o contato
 * dessa situação.
 */

export type LegitimateInterestSkip =
  | 'CONTACT_NOT_FOUND'
  | 'CONTACT_BLOCKED'
  | 'VINCULO_SUPPRESSED'
  | 'CONTACT_OPTED_OUT'
  | 'NO_ELIGIBLE_PHONE';

export type LegitimateInterestOutcome =
  | { status: 'skipped'; reason: LegitimateInterestSkip }
  | { status: 'recorded'; created: number; alreadyRecorded: number; phonesSkipped: number };

export type LegitimateInterestVinculo = {
  externalId: string;
  convenioId: string;
  convenioName: string;
  /** Data da leitura da margem (vira `collectedAt`). */
  observedAt: Date;
  suppressed: boolean;
};

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

const formatDate = (date: Date): string => date.toISOString().slice(0, 10).split('-').reverse().join('/');

/** Proveniência legível (até 500 caracteres) sem dado pessoal: nada de nome, CPF, matrícula, telefone ou e-mail. */
export const buildLegitimateInterestSource = ({
  vinculo,
  contactsSource,
  contactsEnrichedAt,
  eventId,
}: {
  vinculo: Pick<LegitimateInterestVinculo, 'externalId' | 'convenioId' | 'convenioName' | 'observedAt'>;
  contactsSource: string | null;
  contactsEnrichedAt: Date | null;
  eventId: string;
}): string =>
  clip(
    [
      'Margens (legítimo interesse)',
      `vínculo ${clip(vinculo.externalId, 80)}`,
      `convênio ${clip(vinculo.convenioName, 120)} [${clip(vinculo.convenioId, 80)}]`,
      `margem lida em ${formatDate(vinculo.observedAt)}`,
      contactsSource
        ? `contato: ${clip(contactsSource, 120)}${contactsEnrichedAt ? ` em ${formatDate(contactsEnrichedAt)}` : ''}`
        : null,
      `evento ${eventId}`,
    ]
      .filter((part): part is string => part !== null)
      .join(' · '),
    500
  );

export const buildLegitimateInterestText = (reference: string | null): string =>
  [
    'Base legal: legítimo interesse (LGPD, art. 7º, IX) para o primeiro contato com lead encaminhado pelo Margens.',
    reference
      ? `Referência do parecer jurídico vigente no tenant: ${reference}.`
      : 'Sem referência de parecer jurídico vigente no tenant quando o registro foi criado.',
    'Não é consentimento do titular.',
  ].join(' ');

/** Telefone que pode receber a abordagem: está no contato, não é Não Me Perturbe e a fonte não disse que não tem WhatsApp. */
const isSendable = (phone: IncomingPhone, onContact: ReadonlyMap<string, string>): boolean =>
  !phone.doNotDisturb && phone.whatsapp !== false && onContact.has(phone.digits);

export const recordMargensLegitimateInterest = async (
  tx: Tx,
  {
    tenantId,
    contactId,
    phones,
    phonesOnContact,
    vinculo,
    contactsSource,
    contactsEnrichedAt,
    eventId,
    now,
  }: {
    tenantId: string;
    contactId: string;
    /** Telefones do evento (já normalizados). */
    phones: readonly IncomingPhone[];
    /** Telefones do evento que estão de fato neste contato depois de aplicado (dígitos → número gravado). */
    phonesOnContact: ReadonlyMap<string, string>;
    vinculo: LegitimateInterestVinculo;
    contactsSource: string | null;
    contactsEnrichedAt: Date | null;
    eventId: string;
    now: Date;
  }
): Promise<LegitimateInterestOutcome> => {
  const contact = await tx.contact.findFirst({
    where: { id: contactId, tenantId },
    select: { id: true, primaryPhone: true, isBlocked: true, deceasedAt: true },
  });
  if (!contact) {
    return { status: 'skipped', reason: 'CONTACT_NOT_FOUND' };
  }
  if (contact.isBlocked || contact.deceasedAt) {
    return { status: 'skipped', reason: 'CONTACT_BLOCKED' };
  }
  if (vinculo.suppressed) {
    return { status: 'skipped', reason: 'VINCULO_SUPPRESSED' };
  }

  const candidates = phones.filter((phone) => isSendable(phone, phonesOnContact));
  if (candidates.length === 0) {
    return { status: 'skipped', reason: 'NO_ELIGIBLE_PHONE' };
  }

  /* ---------------------------------------------------------------- oposição anterior do titular */
  const contactPhoneRows = await tx.contactPhone.findMany({ where: { tenantId, contactId }, select: { phoneNumber: true } });
  const contactHashes = new Set<string>();
  for (const number of [contact.primaryPhone, ...(contactPhoneRows ?? []).map((row) => row.phoneNumber)]) {
    const fingerprint = fingerprintPhone(number);
    if (fingerprint) contactHashes.add(fingerprint.hash);
  }
  const allHashes = [...new Set([...contactHashes, ...candidates.map((phone) => phone.hash)])];
  const [optOutEvent, revoked, suppressionRows] = await Promise.all([
    tx.outreachEvent.findFirst({ where: { tenantId, contactId, type: 'OPT_OUT_RECEIVED' }, select: { id: true } }),
    tx.contactConsent.findFirst({ where: { tenantId, contactId, revokedAt: { not: null } }, select: { id: true } }),
    tx.suppressionEntry.findMany({ where: { tenantId, phoneHash: { in: allHashes } } }),
  ]);
  const suppressions = (suppressionRows ?? []).filter((entry) => isActiveSuppression(entry, now));
  const holderObjected = suppressions.some(
    (entry) => contactHashes.has(entry.phoneHash) && (entry.reason === 'OPT_OUT' || entry.reason === 'COMPLAINT')
  );
  if (optOutEvent || revoked || holderObjected) {
    return { status: 'skipped', reason: 'CONTACT_OPTED_OUT' };
  }

  /* ---------------------------------------------------------------- um registro por telefone */
  const suppressedHashes = new Set(suppressions.map((entry) => entry.phoneHash));
  const existing = await tx.contactConsent.findMany({
    where: integrationLegitimateInterestWhere(tenantId, contactId),
    select: { phoneHash: true },
  });
  const recordedHashes = new Set((existing ?? []).map((row) => row.phoneHash).filter((hash): hash is string => Boolean(hash)));

  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
  const legitimateInterest = parseOutreachSettings(tenant?.settings ?? null).legalBasis.legitimateInterest;
  const reference = legitimateInterest.enabled ? legitimateInterest.reference : null;
  const source = buildLegitimateInterestSource({ vinculo, contactsSource, contactsEnrichedAt, eventId });
  const consentText = buildLegitimateInterestText(reference);

  let created = 0;
  let alreadyRecorded = 0;
  let phonesSkipped = phones.length - candidates.length;
  for (const phone of candidates) {
    if (suppressedHashes.has(phone.hash)) {
      phonesSkipped += 1;
      continue;
    }
    if (recordedHashes.has(phone.hash)) {
      alreadyRecorded += 1;
      continue;
    }
    await tx.contactConsent.create({
      data: {
        tenantId,
        contactId,
        legalBasis: 'LEGITIMATE_INTEREST',
        sourceType: 'PARTNER',
        source,
        collectedAt: vinculo.observedAt,
        consentText,
        consentVersion: MARGENS_LEGITIMATE_INTEREST_VERSION,
        evidenceUrl: null,
        // Gravado pela integração, não por um usuário: é o que a política reconhece (ver consent.ts).
        recordedById: null,
        phoneHash: phone.hash,
        phoneLast4: phone.last4,
      },
      select: { id: true },
    });
    recordedHashes.add(phone.hash);
    created += 1;
  }
  return { status: 'recorded', created, alreadyRecorded, phonesSkipped };
};

/** Resumo para `processed_integration_events.payload` (só contagens e códigos). */
export const summarizeLegitimateInterest = (outcome: LegitimateInterestOutcome): string | Record<string, number> =>
  outcome.status === 'skipped'
    ? `skipped:${outcome.reason}`
    : { created: outcome.created, alreadyRecorded: outcome.alreadyRecorded, phonesSkipped: outcome.phonesSkipped };

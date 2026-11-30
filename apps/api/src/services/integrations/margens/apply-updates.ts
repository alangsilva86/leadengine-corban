import type { Prisma } from '@prisma/client';

import { replaceMargins, type ApplyOutcome, type EventContext } from './apply-handoff';
import { expireVinculoContacts, hasValidContacts, syncVinculoContactSet, type ChannelContact } from './contact-channels';
import { MARGENS_PROVIDER } from './credentials';
import { recordMargensLegitimateInterest, summarizeLegitimateInterest } from './legitimate-interest';
import { loadPhoneOwners, normalizeIncomingPhones } from './phones';
import { parseVinculoMetadata, toMetadataJson } from './provenance';
import type { ContactsUpdatedData, MarginUpdatedData } from './schemas';

type Tx = Prisma.TransactionClient;

const findVinculo = (tx: Tx, tenantId: string, externalId: string) =>
  tx.contactVinculo.findUnique({
    where: { tenantId_source_externalId: { tenantId, source: MARGENS_PROVIDER, externalId } },
  });

/**
 * `vinculo.margin_updated`: nova leitura de um vínculo já encaminhado. Quando `observedAt` é mais novo que o gravado,
 * a leitura SUBSTITUI o conjunto de margens vigentes — inclusive por um conjunto vazio (`margins: []`: a última
 * leitura não exibiu margem nenhuma, como a de um servidor exonerado) —, atualiza a situação informada e limpa o
 * pedido de nova leitura (`refreshRequestedAt`). Leitura igual ou mais antiga (reenvio, entrega fora de ordem) é
 * aceita sem alterar nada. Vínculo que este tenant não conhece → UNKNOWN_VINCULO.
 */
export const applyMarginUpdated = async (tx: Tx, ctx: EventContext, data: MarginUpdatedData): Promise<ApplyOutcome> => {
  const vinculo = await findVinculo(tx, ctx.tenantId, data.vinculoId);
  if (!vinculo) {
    return { status: 'rejected', code: 'UNKNOWN_VINCULO' };
  }
  const isNewer = data.observedAt.getTime() > vinculo.observedAt.getTime();
  if (isNewer) {
    // Apaga TODAS as margens vigentes e grava só as desta leitura; com a lista vazia o vínculo fica sem margem.
    await replaceMargins(tx, ctx.tenantId, vinculo.id, data.margins);
    await tx.contactVinculo.update({
      where: { id: vinculo.id },
      // Leitura nova chegou: o pedido de nova leitura do atendente (se havia) está atendido.
      data: { observedAt: data.observedAt, refreshRequestedAt: null, ...(data.situation ? { situation: data.situation } : {}) },
    });
  }
  return {
    status: 'applied',
    warnings: [],
    summary: {
      type: 'vinculo.margin_updated',
      vinculoId: vinculo.id,
      contactId: vinculo.contactId,
      marginsReplaced: isNewer,
      margins: isNewer ? data.margins.length : null,
    },
  };
};

/**
 * `vinculo.contacts_updated`: com contato, aplica o conjunto COMPLETO (contact-channels.ts → syncVinculoContactSet:
 * acrescenta o que é novo, suprime os números Não Me Perturbe e tira o que a integração tinha posto e não veio mais)
 * e renova a proveniência — telefone novo ganha o registro de legítimo interesse (legitimate-interest.ts); com `null`,
 * marca o vencimento e tira do contato o que veio do Margens e nunca teve
 * mensagem trocada (expireVinculoContacts). Telefone de outro contato nunca é movido.
 */
export const applyContactsUpdated = async (tx: Tx, ctx: EventContext, data: ContactsUpdatedData): Promise<ApplyOutcome> => {
  const { tenantId, eventId, occurredAt, now } = ctx;
  const vinculo = await findVinculo(tx, tenantId, data.vinculoId);
  if (!vinculo) {
    return { status: 'rejected', code: 'UNKNOWN_VINCULO' };
  }
  const contact: ChannelContact | null = await tx.contact.findFirst({
    where: { id: vinculo.contactId, tenantId },
    select: { id: true, primaryPhone: true, primaryEmail: true, deceasedAt: true },
  });
  if (!contact) {
    return { status: 'rejected', code: 'UNKNOWN_VINCULO' };
  }
  const metadata = parseVinculoMetadata(vinculo.metadata);
  const siblings = await tx.contactVinculo.findMany({
    where: { tenantId, contactId: contact.id },
    select: { id: true, metadata: true, contactsExpiredAt: true, contactsExpiresAt: true },
  });

  if (data.contacts === null) {
    const expired = await expireVinculoContacts(tx, {
      tenantId,
      contact,
      metadata,
      siblingMetadata: (siblings ?? []).filter((row) => row.id !== vinculo.id && hasValidContacts(row, now)).map((row) => row.metadata),
      eventId,
      at: occurredAt,
    });
    await tx.contactVinculo.update({
      where: { id: vinculo.id },
      data: { contactsExpiredAt: occurredAt, metadata: toMetadataJson(expired.metadata) },
    });
    return {
      status: 'applied',
      warnings: [],
      summary: {
        type: 'vinculo.contacts_updated',
        vinculoId: vinculo.id,
        contactId: contact.id,
        expired: true,
        phonesRemoved: expired.removedPhones,
        phonesKept: expired.keptPhones,
        emailsRemoved: expired.removedEmails,
      },
    };
  }

  const incoming = normalizeIncomingPhones(data.contacts.phones);
  const owners = await loadPhoneOwners(
    tx,
    tenantId,
    incoming.filter((phone) => !phone.doNotDisturb).map((phone) => phone.digits)
  );
  const synced = await syncVinculoContactSet(tx, {
    tenantId,
    contact,
    incoming,
    blockedPhones: data.contacts.blockedPhones,
    emails: data.contacts.emails,
    owners,
    siblings: siblings ?? [],
    vinculoId: vinculo.id,
    previousMetadata: metadata,
    eventId,
    at: occurredAt,
    now,
  });

  await tx.contactVinculo.update({
    where: { id: vinculo.id },
    data: {
      contactsSource: data.contacts.source,
      contactsEnrichedAt: data.contacts.enrichedAt,
      contactsExpiresAt: data.contacts.expiresAt,
      contactsExpiredAt: null,
      metadata: toMetadataJson(synced.metadata),
    },
  });
  // Telefone novo do conjunto ganha o registro de legítimo interesse (os que já tinham não são duplicados).
  const legitimateInterest = await recordMargensLegitimateInterest(tx, {
    tenantId,
    contactId: contact.id,
    phones: incoming,
    phonesOnContact: synced.phones.onContact,
    vinculo: {
      externalId: vinculo.externalId,
      convenioId: vinculo.convenioId,
      convenioName: vinculo.convenioName,
      observedAt: vinculo.observedAt,
      suppressed: Boolean(vinculo.suppressedAt),
    },
    contactsSource: data.contacts.source,
    contactsEnrichedAt: data.contacts.enrichedAt,
    eventId,
    now,
  });
  return {
    status: 'applied',
    warnings: [],
    summary: {
      type: 'vinculo.contacts_updated',
      vinculoId: vinculo.id,
      contactId: contact.id,
      expired: false,
      phonesAdded: synced.phones.added.length,
      phonesIgnored: synced.phones.provenance.filter((entry) => entry.status === 'OWNED_BY_OTHER_CONTACT' || entry.status === 'DO_NOT_DISTURB').length,
      phonesRemoved: synced.removedPhones,
      phonesKept: synced.keptPhones,
      emailsRemoved: synced.removedEmails,
      blockedSuppressions: synced.blockedSuppressions,
      discarded: data.contacts.discarded,
      legitimateInterest: summarizeLegitimateInterest(legitimateInterest),
    },
  };
};

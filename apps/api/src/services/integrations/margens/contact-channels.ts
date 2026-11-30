import type { Prisma } from '@prisma/client';

import { fingerprintPhone, toCanonicalPhoneDigits } from '../../outreach/phone-hash';
import { addSuppression } from '../../outreach/suppression';
import { loadPhoneOwners, sortByPreference, type IncomingPhone, type PhoneOwner } from './phones';
import {
  hashEmail,
  isHeldByMargens,
  maskEmail,
  mergeEmailProvenance,
  mergePhoneProvenance,
  parseVinculoMetadata,
  type EmailProvenance,
  type PhoneProvenance,
  type VinculoMetadata,
} from './provenance';

type Tx = Prisma.TransactionClient;

/**
 * Telefones e e-mails que o Margens manda para um contato.
 *
 * Regra central: um telefone (ou e-mail) que já pertence a OUTRO contato não é movido nem causa erro — é ignorado e
 * fica registrado na proveniência do vínculo. O que a integração cria é marcado com origin = 'margens', para o
 * vencimento do contato na origem (`contacts: null`) saber o que pode remover.
 */

export type ChannelContact = {
  id: string;
  primaryPhone: string | null;
  primaryEmail: string | null;
  deceasedAt: Date | null;
};

/** Telefones/e-mails (por hash) que algum vínculo do contato registrou como postos ali pela integração. */
export type MargensOrigins = { phoneHashes: Set<string>; emailHashes: Set<string> };

export const collectMargensOrigins = (metadataList: readonly unknown[]): MargensOrigins => {
  const origins: MargensOrigins = { phoneHashes: new Set(), emailHashes: new Set() };
  for (const raw of metadataList) {
    const contacts = parseVinculoMetadata(raw).contacts;
    for (const phone of contacts?.phones ?? []) {
      if (isHeldByMargens(phone)) origins.phoneHashes.add(phone.hash);
    }
    for (const email of contacts?.emails ?? []) {
      if (isHeldByMargens(email)) origins.emailHashes.add(email.hash);
    }
  }
  return origins;
};

export type AttachPhonesResult = {
  provenance: PhoneProvenance[];
  /** Telefones recebidos que estão no contato depois da operação: dígitos canônicos → número como gravado. */
  onContact: Map<string, string>;
  /** Linhas criadas agora. */
  added: IncomingPhone[];
};

export const attachPhones = async (
  tx: Tx,
  {
    tenantId,
    contact,
    phones,
    owners,
    origins,
    eventId,
    at,
  }: {
    tenantId: string;
    contact: ChannelContact;
    phones: readonly IncomingPhone[];
    owners: ReadonlyMap<string, PhoneOwner>;
    origins: MargensOrigins;
    eventId: string;
    at: Date;
  }
): Promise<AttachPhonesResult> => {
  const provenance: PhoneProvenance[] = [];
  const onContact = new Map<string, string>();
  const added: IncomingPhone[] = [];

  for (const phone of phones) {
    const base = {
      hash: phone.hash,
      last4: phone.last4,
      kind: phone.kind,
      whatsapp: phone.whatsapp,
      ranking: phone.ranking,
      eventId,
      at: at.toISOString(),
    };
    if (phone.doNotDisturb) {
      provenance.push({ ...base, status: 'DO_NOT_DISTURB', origin: null });
      continue;
    }
    const owner = owners.get(phone.digits);
    if (owner && owner.contactId !== contact.id) {
      provenance.push({ ...base, status: 'OWNED_BY_OTHER_CONTACT', origin: null });
      continue;
    }
    if (owner) {
      onContact.set(phone.digits, owner.storedNumber);
      provenance.push({ ...base, status: 'PRESENT', origin: origins.phoneHashes.has(phone.hash) ? 'margens' : 'crm' });
      continue;
    }
    await tx.contactPhone.create({
      data: {
        tenantId,
        contactId: contact.id,
        phoneNumber: phone.e164,
        type: phone.kind === 'MOBILE' ? 'MOBILE' : 'OTHER',
        isPrimary: false,
      },
    });
    onContact.set(phone.digits, phone.e164);
    added.push(phone);
    provenance.push({ ...base, status: 'ADDED', origin: 'margens' });
  }

  // Contato com óbito registrado: todo telefone novo dele entra suprimido.
  if (contact.deceasedAt) {
    for (const phone of added) {
      await addSuppression({ tenantId, phone: phone.e164, reason: 'DECEASED', source: 'margens:deceased', contactId: contact.id }, tx);
    }
  }

  return { provenance, onContact, added };
};

/**
 * Define o telefone principal de um contato que ainda não tem: o preferido (telefone do consentimento, quando
 * informado) e depois a ordem de preferência da fonte. Nunca troca um principal existente.
 */
export const ensurePrimaryPhone = async (
  tx: Tx,
  {
    tenantId,
    contact,
    phones,
    onContact,
    preferredDigits,
  }: {
    tenantId: string;
    contact: ChannelContact;
    phones: readonly IncomingPhone[];
    onContact: ReadonlyMap<string, string>;
    preferredDigits?: string | null;
  }
): Promise<string | null> => {
  if (contact.primaryPhone) {
    return contact.primaryPhone;
  }
  const candidates = sortByPreference(phones.filter((phone) => onContact.has(phone.digits)));
  const chosen = (preferredDigits ? candidates.find((phone) => phone.digits === preferredDigits) : undefined) ?? candidates[0];
  const number = chosen ? onContact.get(chosen.digits) : undefined;
  if (!number) {
    return null;
  }
  await tx.contact.update({ where: { id: contact.id }, data: { primaryPhone: number } });
  await tx.contactPhone.updateMany({ where: { tenantId, contactId: contact.id, phoneNumber: number }, data: { isPrimary: true } });
  contact.primaryPhone = number;
  return number;
};

export const attachEmails = async (
  tx: Tx,
  {
    tenantId,
    contact,
    emails,
    origins,
    eventId,
    at,
  }: {
    tenantId: string;
    contact: ChannelContact;
    emails: readonly string[];
    origins: MargensOrigins;
    eventId: string;
    at: Date;
  }
): Promise<EmailProvenance[]> => {
  const unique = [...new Set(emails)];
  if (unique.length === 0) {
    return [];
  }
  const [emailRows, contactRows] = await Promise.all([
    tx.contactEmail.findMany({ where: { tenantId, email: { in: unique } }, select: { contactId: true, email: true } }),
    tx.contact.findMany({ where: { tenantId, primaryEmail: { in: unique } }, select: { id: true, primaryEmail: true } }),
  ]);
  const owners = new Map<string, string>();
  for (const row of emailRows ?? []) owners.set(row.email, row.contactId);
  for (const row of contactRows ?? []) {
    if (row.primaryEmail && !owners.has(row.primaryEmail)) owners.set(row.primaryEmail, row.id);
  }

  const provenance: EmailProvenance[] = [];
  for (const email of unique) {
    const base = { hash: hashEmail(email), masked: maskEmail(email), eventId, at: at.toISOString() };
    const owner = owners.get(email);
    if (owner && owner !== contact.id) {
      provenance.push({ ...base, status: 'OWNED_BY_OTHER_CONTACT', origin: null });
      continue;
    }
    if (owner) {
      provenance.push({ ...base, status: 'PRESENT', origin: origins.emailHashes.has(base.hash) ? 'margens' : 'crm' });
      continue;
    }
    const makePrimary = !contact.primaryEmail;
    await tx.contactEmail.create({ data: { tenantId, contactId: contact.id, email, isPrimary: makePrimary } });
    if (makePrimary) {
      await tx.contact.update({ where: { id: contact.id }, data: { primaryEmail: email } });
      contact.primaryEmail = email;
    }
    provenance.push({ ...base, status: 'ADDED', origin: 'margens' });
  }
  return provenance;
};

const readString = (value: unknown): string | null => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Telefones que aparecem nos tickets do contato (o pipeline inbound grava o número da conversa em metadata). */
const ticketPhoneDigits = (metadata: unknown): string[] => {
  const record = asRecord(metadata);
  const whatsapp = asRecord(record.whatsapp);
  const jid = readString(whatsapp.remoteJid) ?? readString(asRecord(record.contact).remoteJid);
  const candidates = [
    readString(record.contactPhone),
    readString(asRecord(record.contact).phone),
    readString(whatsapp.phone),
    jid && jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] ?? null : null,
  ];
  return candidates.map((candidate) => toCanonicalPhoneDigits(candidate)).filter((digits): digits is string => digits !== null);
};

/**
 * Telefones do contato que já tiveram mensagem trocada. As mensagens são ligadas ao contato e ao ticket, não ao
 * número; então, havendo qualquer mensagem, contam como "com conversa" o telefone principal (é para ele que o envio
 * sai e é ele que o inbound grava) e os números registrados nos tickets do contato. Sem mensagem nenhuma, nenhum.
 */
export const loadConversationPhoneDigits = async (
  tx: Tx,
  tenantId: string,
  contact: Pick<ChannelContact, 'id' | 'primaryPhone'>
): Promise<Set<string>> => {
  const tickets = await tx.ticket.findMany({ where: { tenantId, contactId: contact.id }, select: { id: true, metadata: true } });
  if (!tickets || tickets.length === 0) {
    return new Set();
  }
  const anyMessage = await tx.message.findFirst({
    where: { tenantId, ticketId: { in: tickets.map((ticket) => ticket.id) } },
    select: { id: true },
  });
  if (!anyMessage) {
    return new Set();
  }
  const digits = new Set<string>(tickets.flatMap((ticket) => ticketPhoneDigits(ticket.metadata)));
  const primary = toCanonicalPhoneDigits(contact.primaryPhone);
  if (primary) digits.add(primary);
  return digits;
};

/**
 * Não Me Perturbe informado pela fonte (`contacts.blockedPhones` e telefones que vieram com `doNotDisturb: true`):
 * cada número entra na lista de supressão do tenant com o motivo NAO_ME_PERTURBE. A supressão é por telefone: se o
 * número já for telefone de algum contato (a marca apareceu DEPOIS do encaminhamento), a política de envio deixa de
 * iniciar conversa por ele — responder a quem escreveu continua possível. Devolve quantas entradas foram criadas.
 */
export const applyBlockedPhones = async (
  tx: Tx,
  { tenantId, contactId, phones }: { tenantId: string; contactId: string | null; phones: readonly string[] }
): Promise<number> => {
  let created = 0;
  for (const phone of new Set(phones)) {
    const result = await addSuppression({ tenantId, phone, reason: 'NAO_ME_PERTURBE', source: 'margens:do_not_disturb', contactId }, tx);
    if (result?.created) created += 1;
  }
  return created;
};

export type ExpireContactsResult = {
  metadata: VinculoMetadata;
  removedPhones: number;
  keptPhones: number;
  removedEmails: number;
  /** O telefone principal do contato estava entre os removidos (o contato ficou com outro, ou sem nenhum). */
  primaryPhoneRemoved: boolean;
};

/** Hashes do conjunto que acabou de chegar: o que estiver nele continua no contato. */
export type KeepSet = { phoneHashes: ReadonlySet<string>; emailHashes: ReadonlySet<string> };

/**
 * Tira do contato o que a integração pôs ali por este vínculo e não vale mais — telefones que nunca tiveram mensagem
 * trocada e e-mails —, desde que outro vínculo do mesmo contato, ainda vigente, não forneça o mesmo dado. Telefone
 * com conversa fica (e passa a ser dado do próprio CRM). Três chamadores:
 *
 *   * `vinculo.contacts_updated` com `contacts: null` — o contato venceu ou foi apagado na origem (sem `keep`);
 *   * vencimento aplicado pelo próprio LeadEngine quando `contactsExpiresAt` passa (contact-expiry.ts, sem `keep`);
 *   * conjunto novo (`vinculo.handoff` / `vinculo.contacts_updated` com contatos): `contacts` é o conjunto COMPLETO,
 *     então o que não veio mais sai — `keep` traz os hashes do que veio.
 */
export const expireVinculoContacts = async (
  tx: Tx,
  {
    tenantId,
    contact,
    metadata,
    siblingMetadata,
    keep,
    eventId,
    at,
  }: {
    tenantId: string;
    contact: ChannelContact;
    metadata: VinculoMetadata;
    /** Metadata dos OUTROS vínculos do contato cujo contato ainda não venceu. */
    siblingMetadata: readonly unknown[];
    keep?: KeepSet | undefined;
    eventId: string;
    at: Date;
  }
): Promise<ExpireContactsResult> => {
  const stillProvided = collectMargensOrigins(siblingMetadata);
  const phones = metadata.contacts?.phones ?? [];
  const emails = metadata.contacts?.emails ?? [];
  const stamp = { eventId, at: at.toISOString() };
  const removedStatus = keep ? ('REMOVED_NOT_IN_SET' as const) : ('REMOVED_EXPIRED' as const);
  let primaryPhoneRemoved = false;

  /* ---------------------------------------------------------------- telefones */
  const candidateHashes = new Set(
    phones
      .filter((phone) => isHeldByMargens(phone) && !stillProvided.phoneHashes.has(phone.hash) && !keep?.phoneHashes.has(phone.hash))
      .map((phone) => phone.hash)
  );
  const removedPhoneHashes = new Set<string>();
  const keptPhoneHashes = new Set<string>();
  if (candidateHashes.size > 0) {
    // A trilha só tem o hash: as linhas do contato são reencontradas por ele.
    const rows = await tx.contactPhone.findMany({
      where: { tenantId, contactId: contact.id },
      select: { id: true, phoneNumber: true },
    });
    const conversation = await loadConversationPhoneDigits(tx, tenantId, contact);
    const removableIds: string[] = [];
    const removedDigits = new Set<string>();
    for (const row of rows ?? []) {
      const fingerprint = fingerprintPhone(row.phoneNumber);
      if (!fingerprint || !candidateHashes.has(fingerprint.hash)) continue;
      if (conversation.has(fingerprint.digits)) {
        keptPhoneHashes.add(fingerprint.hash);
        continue;
      }
      removableIds.push(row.id);
      removedDigits.add(fingerprint.digits);
      removedPhoneHashes.add(fingerprint.hash);
    }
    if (removableIds.length > 0) {
      await tx.contactPhone.deleteMany({ where: { tenantId, contactId: contact.id, id: { in: removableIds } } });
      const primaryDigits = toCanonicalPhoneDigits(contact.primaryPhone);
      if (primaryDigits && removedDigits.has(primaryDigits)) {
        primaryPhoneRemoved = true;
        const next = await tx.contactPhone.findFirst({ where: { tenantId, contactId: contact.id }, orderBy: { createdAt: 'asc' } });
        await tx.contact.update({ where: { id: contact.id }, data: { primaryPhone: next?.phoneNumber ?? null } });
        if (next) {
          await tx.contactPhone.updateMany({ where: { tenantId, contactId: contact.id, phoneNumber: next.phoneNumber }, data: { isPrimary: true } });
        }
        contact.primaryPhone = next?.phoneNumber ?? null;
      }
    }
  }

  const nextPhones = phones.map((phone): PhoneProvenance => {
    if (!candidateHashes.has(phone.hash)) {
      return phone;
    }
    if (keptPhoneHashes.has(phone.hash)) {
      // Ficou porque já tem conversa: passa a ser dado do próprio CRM (não sai num vencimento futuro).
      return { ...phone, ...stamp, status: 'KEPT_CONVERSATION', origin: 'crm' };
    }
    // Removido agora — ou já não estava no contato (alguém tirou à mão): de todo modo não é mais mantido pelo Margens.
    return { ...phone, ...stamp, status: removedStatus, origin: 'margens' };
  });

  /* ---------------------------------------------------------------- e-mails (não há conversa por e-mail: saem) */
  const emailCandidates = new Set(
    emails
      .filter((entry) => isHeldByMargens(entry) && !stillProvided.emailHashes.has(entry.hash) && !keep?.emailHashes.has(entry.hash))
      .map((entry) => entry.hash)
  );
  let removedEmails = 0;
  if (emailCandidates.size > 0) {
    const rows = await tx.contactEmail.findMany({ where: { tenantId, contactId: contact.id }, select: { id: true, email: true } });
    const removable = (rows ?? []).filter((row) => emailCandidates.has(hashEmail(row.email)));
    removedEmails = removable.length;
    if (removable.length > 0) {
      await tx.contactEmail.deleteMany({ where: { tenantId, contactId: contact.id, id: { in: removable.map((row) => row.id) } } });
      if (contact.primaryEmail && removable.some((row) => row.email === contact.primaryEmail)) {
        const next = await tx.contactEmail.findFirst({ where: { tenantId, contactId: contact.id }, orderBy: { createdAt: 'asc' } });
        await tx.contact.update({ where: { id: contact.id }, data: { primaryEmail: next?.email ?? null } });
        if (next) {
          await tx.contactEmail.updateMany({ where: { tenantId, contactId: contact.id, email: next.email }, data: { isPrimary: true } });
        }
        contact.primaryEmail = next?.email ?? null;
      }
    }
  }
  const nextEmails = emails.map((entry): EmailProvenance =>
    emailCandidates.has(entry.hash) ? { ...entry, ...stamp, status: removedStatus, origin: 'margens' } : entry
  );

  return {
    metadata: { ...metadata, contacts: { phones: nextPhones, emails: nextEmails } },
    removedPhones: removedPhoneHashes.size,
    keptPhones: keptPhoneHashes.size,
    removedEmails,
    primaryPhoneRemoved,
  };
};

/** Vínculo do contato, com o que é preciso para saber se o contato dele ainda vale. */
export type SiblingVinculo = { id: string; metadata: unknown; contactsExpiredAt: Date | null; contactsExpiresAt: Date | null };

/** O contato do vínculo ainda vale: não venceu na origem nem passou do prazo informado (`expiresAt`). */
export const hasValidContacts = (vinculo: Pick<SiblingVinculo, 'contactsExpiredAt' | 'contactsExpiresAt'>, now: Date): boolean =>
  !vinculo.contactsExpiredAt && !(vinculo.contactsExpiresAt && vinculo.contactsExpiresAt.getTime() <= now.getTime());

export type SyncContactSetResult = {
  /** Metadata do vínculo com a trilha atualizada (o chamador grava). */
  metadata: VinculoMetadata;
  phones: AttachPhonesResult;
  /** Telefones do conjunto que podem ser usados (sem os marcados Não Me Perturbe). */
  usable: IncomingPhone[];
  blockedSuppressions: number;
  removedPhones: number;
  keptPhones: number;
  removedEmails: number;
};

/**
 * Aplica o conjunto de contatos de um vínculo (`vinculo.handoff` e `vinculo.contacts_updated` com contatos). O
 * conjunto é COMPLETO e atual, não um acréscimo:
 *   1. o que veio e ainda não estava no contato é acrescentado (telefone de outro contato é ignorado e registrado);
 *   2. `blockedPhones` e telefones marcados Não Me Perturbe vão para a lista de supressão (nunca para o contato);
 *   3. o que a integração tinha posto por este vínculo e NÃO veio mais é removido, se nunca teve conversa e nenhum
 *      outro vínculo vigente do contato o fornece. Telefone posto pelo CRM/WhatsApp nunca sai por aqui.
 */
export const syncVinculoContactSet = async (
  tx: Tx,
  {
    tenantId,
    contact,
    incoming,
    blockedPhones,
    emails,
    owners,
    siblings,
    vinculoId,
    previousMetadata,
    preferredDigits,
    eventId,
    at,
    now,
  }: {
    tenantId: string;
    contact: ChannelContact;
    incoming: readonly IncomingPhone[];
    blockedPhones: readonly string[];
    emails: readonly string[];
    owners: ReadonlyMap<string, PhoneOwner>;
    /** Todos os vínculos do contato (inclusive o do evento, se já existe). */
    siblings: readonly SiblingVinculo[];
    /** Id interno do vínculo do evento; `null` quando ele ainda vai ser criado. */
    vinculoId: string | null;
    previousMetadata: VinculoMetadata;
    preferredDigits?: string | null;
    eventId: string;
    at: Date;
    now: Date;
  }
): Promise<SyncContactSetResult> => {
  const usable = incoming.filter((phone) => !phone.doNotDisturb);
  const origins = collectMargensOrigins(siblings.map((row) => row.metadata));

  const phones = await attachPhones(tx, { tenantId, contact, phones: incoming, owners, origins, eventId, at });
  await ensurePrimaryPhone(tx, { tenantId, contact, phones: usable, onContact: phones.onContact, preferredDigits: preferredDigits ?? null });
  const emailProvenance = await attachEmails(tx, { tenantId, contact, emails, origins, eventId, at });

  const blockedSuppressions = await applyBlockedPhones(tx, {
    tenantId,
    contactId: contact.id,
    phones: [...blockedPhones, ...incoming.filter((phone) => phone.doNotDisturb).map((phone) => phone.e164)],
  });

  const previousPhones = previousMetadata.contacts?.phones ?? [];
  const heldBefore = new Set(previousPhones.filter(isHeldByMargens).map((entry) => entry.hash));
  const merged: VinculoMetadata = {
    ...previousMetadata,
    contacts: {
      // Telefone que a integração tinha posto e agora veio como Não Me Perturbe continua na trilha como "posto pelo
      // Margens": é assim que o passo seguinte o encontra para remover (ou manter, se já teve conversa).
      phones: mergePhoneProvenance(
        previousPhones,
        phones.provenance.filter((entry) => !(entry.status === 'DO_NOT_DISTURB' && heldBefore.has(entry.hash)))
      ),
      emails: mergeEmailProvenance(previousMetadata.contacts?.emails ?? [], emailProvenance),
    },
  };

  const released = await expireVinculoContacts(tx, {
    tenantId,
    contact,
    metadata: merged,
    siblingMetadata: siblings.filter((row) => row.id !== vinculoId && hasValidContacts(row, now)).map((row) => row.metadata),
    keep: { phoneHashes: new Set(usable.map((phone) => phone.hash)), emailHashes: new Set(emails.map((email) => hashEmail(email))) },
    eventId,
    at,
  });
  if (released.primaryPhoneRemoved) {
    // O principal saiu do conjunto: se o contato ficou sem principal, entra o preferido entre os que vieram.
    await ensurePrimaryPhone(tx, { tenantId, contact, phones: usable, onContact: phones.onContact, preferredDigits: preferredDigits ?? null });
  }

  return {
    metadata: released.metadata,
    phones,
    usable,
    blockedSuppressions,
    removedPhones: released.removedPhones,
    keptPhones: released.keptPhones,
    removedEmails: released.removedEmails,
  };
};

export { loadPhoneOwners };

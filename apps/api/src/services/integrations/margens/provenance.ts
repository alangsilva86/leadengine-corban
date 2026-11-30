import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

import type { ParsedActorRef } from './schemas';

/**
 * Trilha guardada em `contact_vinculos.metadata`: quem encaminhou e o que foi feito com cada telefone e e-mail
 * recebido. É por ela que o vencimento do contato sabe quais telefones "vieram do Margens".
 *
 * A trilha NÃO guarda telefone nem e-mail: só o hash (o mesmo sha256 da lista de supressão, para o telefone), os 4
 * últimos dígitos e o e-mail mascarado. Na hora de remover, as linhas do contato são reencontradas pelo hash.
 */

export type PhoneProvenanceStatus =
  /** A integração criou o telefone no contato. */
  | 'ADDED'
  /** O telefone já era do contato. */
  | 'PRESENT'
  /** Pertence a OUTRO contato: não foi movido nem gravado. */
  | 'OWNED_BY_OTHER_CONTACT'
  /** Veio marcado como Não Me Perturbe: não foi gravado. */
  | 'DO_NOT_DISTURB'
  /** O contato venceu na origem e o telefone foi removido. */
  | 'REMOVED_EXPIRED'
  /** O conjunto de contatos do vínculo mudou na origem e o telefone não veio mais: foi removido. */
  | 'REMOVED_NOT_IN_SET'
  /** O contato venceu (ou o telefone saiu do conjunto) na origem, mas o telefone já tinha conversa e ficou. */
  | 'KEPT_CONVERSATION';

export type PhoneProvenance = {
  hash: string;
  last4: string;
  kind: 'MOBILE' | 'LANDLINE';
  whatsapp: boolean | null;
  ranking: number | null;
  status: PhoneProvenanceStatus;
  /** Quem pôs o telefone no contato: a integração ('margens') ou o próprio CRM/WhatsApp ('crm'). */
  origin: 'margens' | 'crm' | null;
  eventId: string;
  at: string;
};

export type EmailProvenanceStatus = 'ADDED' | 'PRESENT' | 'OWNED_BY_OTHER_CONTACT' | 'REMOVED_EXPIRED' | 'REMOVED_NOT_IN_SET';

export type EmailProvenance = {
  /** sha256 do e-mail em minúsculas. */
  hash: string;
  /** E-mail mascarado para exibição (primeira letra + domínio). */
  masked: string;
  status: EmailProvenanceStatus;
  origin: 'margens' | 'crm' | null;
  eventId: string;
  at: string;
};

export type VinculoMetadata = {
  handoff?: {
    eventId: string;
    at: string;
    requestedBy: ParsedActorRef;
    approach?: { status: string; attempts: number; lastChannel?: string | undefined };
    matchedBy: 'vinculo' | 'personKey' | 'phone' | 'created';
  };
  contacts?: {
    phones: PhoneProvenance[];
    emails: EmailProvenance[];
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseVinculoMetadata = (value: unknown): VinculoMetadata => {
  if (!isRecord(value)) {
    return {};
  }
  const metadata: VinculoMetadata = {};
  if (isRecord(value.handoff)) {
    metadata.handoff = value.handoff as NonNullable<VinculoMetadata['handoff']>;
  }
  if (isRecord(value.contacts)) {
    const phones = Array.isArray(value.contacts.phones) ? value.contacts.phones : [];
    const emails = Array.isArray(value.contacts.emails) ? value.contacts.emails : [];
    metadata.contacts = {
      phones: phones.filter((entry): entry is PhoneProvenance => isRecord(entry) && typeof entry.hash === 'string'),
      emails: emails.filter((entry): entry is EmailProvenance => isRecord(entry) && typeof entry.hash === 'string'),
    };
  }
  return metadata;
};

export const toMetadataJson = (metadata: VinculoMetadata): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(metadata)) as Prisma.InputJsonValue;

/** A entrada nova vale; quem não veio de novo continua como estava. */
export const mergePhoneProvenance = (previous: readonly PhoneProvenance[], incoming: readonly PhoneProvenance[]): PhoneProvenance[] => {
  const merged = new Map<string, PhoneProvenance>(previous.map((entry) => [entry.hash, entry]));
  for (const entry of incoming) merged.set(entry.hash, entry);
  return [...merged.values()];
};

export const mergeEmailProvenance = (previous: readonly EmailProvenance[], incoming: readonly EmailProvenance[]): EmailProvenance[] => {
  const merged = new Map<string, EmailProvenance>(previous.map((entry) => [entry.hash, entry]));
  for (const entry of incoming) merged.set(entry.hash, entry);
  return [...merged.values()];
};

/** Telefone/e-mail que está no contato por causa da integração (candidato a sair quando o contato vencer na origem). */
export const isHeldByMargens = (entry: Pick<PhoneProvenance | EmailProvenance, 'origin' | 'status'>): boolean =>
  entry.origin === 'margens' && (entry.status === 'ADDED' || entry.status === 'PRESENT');

export const hashEmail = (email: string): string => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export const maskEmail = (email: string): string => {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
};

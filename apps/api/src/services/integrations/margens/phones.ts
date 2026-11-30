import type { Prisma } from '@prisma/client';

import { phoneVariants } from '../../outreach/consent';
import { fingerprintPhone, toCanonicalPhoneDigits } from '../../outreach/phone-hash';
import { E164_PATTERN, type ParsedPhoneSnapshot } from './schemas';

type Tx = Prisma.TransactionClient;

/** Telefone recebido, já normalizado. `digits` é a forma canônica (a mesma do hash da lista de supressão). */
export type IncomingPhone = {
  e164: string;
  digits: string;
  hash: string;
  last4: string;
  kind: ParsedPhoneSnapshot['kind'];
  whatsapp: boolean | null;
  verified: boolean | null;
  ranking: number | null;
  /** `true` = a fonte diz que está no Não Me Perturbe: nunca deveria ter sido enviado e não é gravado. */
  doNotDisturb: boolean;
};

export const isValidE164 = (value: string): boolean => E164_PATTERN.test(value) && fingerprintPhone(value) !== null;

/** Normaliza e remove repetidos (o mesmo número com e sem o nono dígito conta uma vez). Só recebe E.164 válido. */
export const normalizeIncomingPhones = (phones: readonly ParsedPhoneSnapshot[]): IncomingPhone[] => {
  const byDigits = new Map<string, IncomingPhone>();
  for (const phone of phones) {
    const fingerprint = fingerprintPhone(phone.e164);
    if (!fingerprint || byDigits.has(fingerprint.digits)) {
      continue;
    }
    byDigits.set(fingerprint.digits, {
      e164: phone.e164,
      digits: fingerprint.digits,
      hash: fingerprint.hash,
      last4: fingerprint.last4,
      kind: phone.kind,
      whatsapp: phone.whatsapp ?? null,
      verified: phone.verified ?? null,
      ranking: phone.ranking ?? null,
      doNotDisturb: phone.doNotDisturb === true,
    });
  }
  return [...byDigits.values()];
};

/**
 * Ordem de preferência para telefone principal e para achar o contato pelo telefone: WhatsApp confirmado, celular,
 * verificado, melhor posição no ranking da fonte (menor primeiro) e, no empate, a ordem em que vieram.
 */
export const sortByPreference = (phones: readonly IncomingPhone[]): IncomingPhone[] => {
  const score = (phone: IncomingPhone): number =>
    (phone.whatsapp === true ? 0 : 8) + (phone.kind === 'MOBILE' ? 0 : 4) + (phone.verified === true ? 0 : 2);
  return phones
    .map((phone, index) => ({ phone, index }))
    .sort(
      (a, b) =>
        score(a.phone) - score(b.phone) ||
        (a.phone.ranking ?? Number.MAX_SAFE_INTEGER) - (b.phone.ranking ?? Number.MAX_SAFE_INTEGER) ||
        a.index - b.index
    )
    .map(({ phone }) => phone);
};

export type PhoneOwner = { contactId: string; storedNumber: string };

/**
 * Dono atual de cada telefone no tenant (linha em contact_phones ou telefone principal de um contato), pela forma
 * canônica: "+5562991234567", "5562991234567" e o celular antigo sem o nono dígito são o mesmo número.
 */
export const loadPhoneOwners = async (tx: Tx, tenantId: string, digitsList: readonly string[]): Promise<Map<string, PhoneOwner>> => {
  const owners = new Map<string, PhoneOwner>();
  if (digitsList.length === 0) {
    return owners;
  }
  const wanted = new Set(digitsList);
  const variants = [...new Set(digitsList.flatMap((digits) => phoneVariants(digits)))];
  const [phoneRows, contactRows] = await Promise.all([
    tx.contactPhone.findMany({
      where: { tenantId, phoneNumber: { in: variants } },
      select: { contactId: true, phoneNumber: true },
    }),
    tx.contact.findMany({
      where: { tenantId, primaryPhone: { in: variants } },
      select: { id: true, primaryPhone: true },
    }),
  ]);
  const register = (stored: string | null, contactId: string) => {
    const digits = toCanonicalPhoneDigits(stored);
    if (stored && digits && wanted.has(digits) && !owners.has(digits)) {
      owners.set(digits, { contactId, storedNumber: stored });
    }
  };
  // A linha de contact_phones vale antes do telefone principal solto (é onde a unicidade por tenant é garantida).
  for (const row of phoneRows ?? []) register(row.phoneNumber, row.contactId);
  for (const row of contactRows ?? []) register(row.primaryPhone, row.id);
  return owners;
};

export const samePhone = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const left = toCanonicalPhoneDigits(a);
  return left !== null && left === toCanonicalPhoneDigits(b);
};

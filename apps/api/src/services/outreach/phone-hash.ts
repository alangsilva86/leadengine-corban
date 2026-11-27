import { createHash } from 'node:crypto';

/** 0 + CSP + DDD + assinante: 13 (fixo/celular antigo de 8 dígitos) ou 14 dígitos (celular), com UM "0" inicial. */
export const isNationalCarrierFormat = (digits: string): boolean =>
  (digits.length === 13 || digits.length === 14) && digits.charAt(0) === '0' && digits.charAt(1) !== '0';

/**
 * Remove "0 + CSP" e devolve 55 + DDD + assinante, ou `null` quando a leitura com operadora não se sustenta (ambíguo:
 * melhor não gerar hash do que gerar o hash de outro número).
 */
const stripCarrierCode = (digits: string): string | null => {
  const ddd = digits.slice(3, 5);
  const subscriber = digits.slice(5);
  if (!/^[1-9]{2}$/.test(ddd)) {
    return null;
  }
  const validSubscriber = subscriber.length === 9 ? /^9\d{8}$/.test(subscriber) : /^[2-9]\d{7}$/.test(subscriber);
  return validSubscriber ? `55${ddd}${subscriber}` : null;
};

/**
 * Telefone canônico para a lista de supressão: dígitos E.164 (sem "+"), sha256 em hex.
 *
 * Regras de canonização (para que a mesma pessoa tenha sempre o mesmo hash, venha o número do WhatsApp, de um
 * cadastro manual ou de uma lista Não Me Perturbe):
 *   * remove tudo que não é dígito; "00" inicial (prefixo internacional) e "0" de tronco são descartados;
 *   * discagem nacional com código de operadora (CSP): 0 + CSP (2 dígitos) + DDD + assinante, como em
 *     "0 21 11 91234-5678", "0xx21 11 91234-5678" ou "015 11 3333-4444" (13–14 dígitos começando com UM "0"; o "0" de
 *     tronco sem operadora tem 11–12). O CSP é descartado. Só normaliza quando a forma é inequívoca — CSP sem "0"
 *     inicial, DDD sem "0", assinante com 9 dígitos começando por 9 (celular) ou 8 dígitos começando por 2–9; fora
 *     disso devolve `null` (sem hash) em vez de adivinhar: um hash errado nunca casaria com a lista de supressão;
 *   * com "+", o DDI informado é mantido (nunca prefixa 55 em número de outro país);
 *   * 10–11 dígitos sem DDI → número brasileiro com DDD: prefixa 55;
 *   * celular brasileiro antigo com 8 dígitos (55 + DDD + [6-9]xxxxxxx, como ainda aparece em JIDs do WhatsApp)
 *     ganha o nono dígito: 55 11 8888-7777 → 55 11 9 8888-7777. Fixos (2–5) ficam como estão;
 *   * fora disso aceita 8–15 dígitos como vieram (outros países).
 */
export const toCanonicalPhoneDigits = (raw: string | null | undefined): string | null => {
  if (typeof raw !== 'string') {
    return null;
  }
  let digits = raw.replace(/\D+/g, '');
  if (!digits) {
    return null;
  }
  const hasPlus = raw.trim().startsWith('+');
  if (!hasPlus && isNationalCarrierFormat(digits)) {
    const national = stripCarrierCode(digits);
    if (!national) {
      return null;
    }
    digits = national;
  } else if (!hasPlus && digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (!hasPlus && digits.startsWith('0')) {
    // "0" de tronco nacional: 011 98888-7777 → 11 98888-7777.
    digits = digits.slice(1);
  }
  // 10–11 dígitos sem "+" = DDD + assinante (inclusive DDD 55, RS): sempre nacional.
  if (!hasPlus && (digits.length === 10 || digits.length === 11)) {
    digits = `55${digits}`;
  }
  if (digits.startsWith('55') && digits.length === 12) {
    const subscriberFirst = digits.charAt(4);
    if (subscriberFirst >= '6' && subscriberFirst <= '9') {
      digits = `${digits.slice(0, 4)}9${digits.slice(4)}`;
    }
  }
  if (digits.length < 8 || digits.length > 15) {
    return null;
  }
  return digits;
};

export const hashPhoneDigits = (digits: string): string => createHash('sha256').update(digits).digest('hex');

export type PhoneFingerprint = { digits: string; hash: string; last4: string };

export const fingerprintPhone = (raw: string | null | undefined): PhoneFingerprint | null => {
  const digits = toCanonicalPhoneDigits(raw);
  if (!digits) {
    return null;
  }
  return { digits, hash: hashPhoneDigits(digits), last4: digits.slice(-4) };
};

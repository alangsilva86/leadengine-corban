import { createHash } from 'node:crypto';

/**
 * Telefone canônico para a lista de supressão: dígitos E.164 (sem "+"), sha256 em hex.
 *
 * Regras de canonização (para que a mesma pessoa tenha sempre o mesmo hash, venha o número do WhatsApp, de um
 * cadastro manual ou de uma lista Não Me Perturbe):
 *   * remove tudo que não é dígito; "00" inicial (prefixo internacional) e "0" de tronco são descartados;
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
  if (!hasPlus && digits.startsWith('00')) {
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

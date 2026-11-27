import { isJidBroadcast, isJidGroup, isJidNewsletter, isJidStatusBroadcast, isLidUser, jidNormalizedUser } from 'baileys';

/** Mantém só os dígitos de um telefone/JID (`+55 (11) 98888-7777` → `5511988887777`). */
export const toDigits = (value: string): string => value.split('@')[0]!.split(':')[0]!.replace(/\D+/g, '');

/** `5511988887777` → `5511988887777@s.whatsapp.net`. */
export const toUserJid = (digits: string): string => `${digits}@s.whatsapp.net`;

/**
 * Celulares brasileiros: o número cadastrado no WhatsApp pode ou não ter o 9º dígito (contas antigas
 * ficaram com 8 dígitos). Devolve as variantes a consultar, na ordem de preferência, começando pela informada.
 * - 55 + DDD + 9 + 8 dígitos (13 dígitos) → também sem o 9;
 * - 55 + DDD + 8 dígitos começando em 6-9 (celular antigo, 12 dígitos) → também com o 9.
 * Fixos (8 dígitos começando em 2-5) e números de outros países não ganham variantes.
 */
export const phoneCandidates = (digits: string): string[] => {
  const candidates = [digits];
  if (!digits.startsWith('55')) {
    return candidates;
  }

  const ddd = digits.slice(2, 4);
  const subscriber = digits.slice(4);
  if (!/^[1-9][0-9]$/.test(ddd)) {
    return candidates;
  }

  if (subscriber.length === 9 && subscriber.startsWith('9') && /^[6-9]$/.test(subscriber[1] ?? '')) {
    candidates.push(`55${ddd}${subscriber.slice(1)}`);
  } else if (subscriber.length === 8 && /^[6-9]$/.test(subscriber[0] ?? '')) {
    candidates.push(`55${ddd}9${subscriber}`);
  }

  return candidates;
};

/** Chats que nunca são encaminhados para a API (status, canais, listas de transmissão). */
export const isIgnoredChat = (jid: string | null | undefined): boolean => {
  if (!jid) return true;
  return Boolean(isJidStatusBroadcast(jid) || isJidNewsletter(jid) || isJidBroadcast(jid));
};

export const isGroupJid = (jid: string | null | undefined): boolean => Boolean(jid && isJidGroup(jid));

export const isLidJid = (jid: string | null | undefined): boolean => Boolean(jid && isLidUser(jid));

/** JID de usuário sem device/agent (`5511...:12@s.whatsapp.net` → `5511...@s.whatsapp.net`). */
export const normalizeUserJid = (jid: string): string => jidNormalizedUser(jid) || jid;

export type OnWhatsAppFn = (...phoneNumbers: string[]) => Promise<{ jid: string; exists: boolean }[] | undefined>;

export class RecipientNotOnWhatsAppError extends Error {
  constructor(readonly to: string) {
    super(`O número ${to} não está no WhatsApp`);
    this.name = 'RecipientNotOnWhatsAppError';
  }
}

export class InvalidRecipientError extends Error {
  constructor(readonly to: string) {
    super(`Destinatário inválido: "${to}"`);
    this.name = 'InvalidRecipientError';
  }
}

type CacheEntry = { jid: string; expiresAt: number };

/**
 * Resolve o JID real de um destinatário (E.164) perguntando ao WhatsApp, com cache.
 * JIDs completos (`...@g.us`, `...@s.whatsapp.net`, `...@lid`) são usados como vieram.
 */
export class JidResolver {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
  ) {}

  private get ttlMs(): number {
    return this.options.ttlMs ?? 24 * 60 * 60 * 1000;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  async resolve(to: string, onWhatsApp: OnWhatsAppFn): Promise<string> {
    const trimmed = to.trim();
    if (trimmed.includes('@')) {
      const [user, server] = trimmed.split('@');
      if (!user || !server) throw new InvalidRecipientError(to);
      return trimmed;
    }

    const digits = toDigits(trimmed);
    if (digits.length < 8 || digits.length > 15) {
      throw new InvalidRecipientError(to);
    }

    const cached = this.cache.get(digits);
    if (cached && cached.expiresAt > this.now()) {
      return cached.jid;
    }

    const candidates = phoneCandidates(digits);
    const results = (await onWhatsApp(...candidates.map((candidate) => `+${candidate}`))) ?? [];
    const existing = new Map<string, string>();
    for (const result of results) {
      if (result?.exists && typeof result.jid === 'string') {
        existing.set(toDigits(result.jid), normalizeUserJid(result.jid));
      }
    }

    const match = candidates.map((candidate) => existing.get(candidate)).find((jid): jid is string => Boolean(jid))
      // Resposta com JID que não bate com nenhuma variante (ex.: servidor normalizou o número): usa a primeira.
      ?? existing.values().next().value;

    if (!match) {
      throw new RecipientNotOnWhatsAppError(to);
    }

    this.remember(digits, match);
    return match;
  }

  private remember(digits: string, jid: string): void {
    const maxEntries = this.options.maxEntries ?? 10_000;
    if (this.cache.size >= maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(digits, { jid, expiresAt: this.now() + this.ttlMs });
  }

  clear(): void {
    this.cache.clear();
  }
}

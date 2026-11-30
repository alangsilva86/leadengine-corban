import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import type { MetaLoginPurpose } from '../../../../config/meta';

/**
 * `state` do login na Meta: base64url(JSON {tenantId, userId, purpose, nonce, exp, reconnectAssetId?}) + "." +
 * base64url(HMAC-SHA256(segredo do app, "meta-oauth-state:" + payload)).
 *
 * O callback é público: é o `state` que diz de qual tenant e de qual usuário é o login. Sem o segredo do app ninguém
 * forja um `state`; com 15 minutos de validade e o nonce de uso único (por processo, ver `claimOAuthStateNonce`),
 * um `state` capturado não serve para criar uma segunda autorização.
 */

export const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

const DOMAIN = 'meta-oauth-state:';

export type MetaOAuthStatePayload = {
  tenantId: string;
  userId: string;
  purpose: MetaLoginPurpose;
  nonce: string;
  /** Epoch em milissegundos. */
  exp: number;
  reconnectAssetId?: string | undefined;
};

const PayloadSchema = z
  .object({
    tenantId: z.string().min(1).max(100),
    userId: z.string().min(1).max(100),
    purpose: z.enum(['messaging', 'leads']),
    nonce: z.string().min(16).max(100),
    exp: z.number().int().positive(),
    reconnectAssetId: z.string().min(1).max(100).optional(),
  })
  .strict();

export type OAuthStateErrorReason = 'STATE_INVALID' | 'STATE_EXPIRED';

export class MetaOAuthStateError extends Error {
  constructor(public readonly reason: OAuthStateErrorReason) {
    super(reason === 'STATE_EXPIRED' ? 'O login na Meta expirou.' : 'O retorno do login na Meta não é válido.');
    this.name = 'MetaOAuthStateError';
  }
}

const mac = (encodedPayload: string, appSecret: string) =>
  createHmac('sha256', appSecret).update(`${DOMAIN}${encodedPayload}`).digest();

export const signOAuthState = (
  input: { tenantId: string; userId: string; purpose: MetaLoginPurpose; reconnectAssetId?: string | null },
  { appSecret, now = Date.now() }: { appSecret: string; now?: number }
): { state: string; payload: MetaOAuthStatePayload } => {
  const payload: MetaOAuthStatePayload = {
    tenantId: input.tenantId,
    userId: input.userId,
    purpose: input.purpose,
    nonce: randomBytes(18).toString('base64url'),
    exp: now + OAUTH_STATE_TTL_MS,
    ...(input.reconnectAssetId ? { reconnectAssetId: input.reconnectAssetId } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { state: `${encoded}.${mac(encoded, appSecret).toString('base64url')}`, payload };
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Confere assinatura (tempo constante) e validade. Lança `MetaOAuthStateError`. */
export const verifyOAuthState = (
  state: unknown,
  { appSecret, now = Date.now() }: { appSecret: string; now?: number }
): MetaOAuthStatePayload => {
  if (typeof state !== 'string' || state.length === 0 || state.length > 2048) {
    throw new MetaOAuthStateError('STATE_INVALID');
  }
  const parts = state.split('.');
  if (parts.length !== 2) throw new MetaOAuthStateError('STATE_INVALID');
  const [encoded, signature] = parts as [string, string];
  if (!BASE64URL.test(encoded) || !BASE64URL.test(signature)) throw new MetaOAuthStateError('STATE_INVALID');

  const expected = mac(encoded, appSecret);
  const received = Buffer.from(signature, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new MetaOAuthStateError('STATE_INVALID');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new MetaOAuthStateError('STATE_INVALID');
  }
  const parsed = PayloadSchema.safeParse(decoded);
  if (!parsed.success) throw new MetaOAuthStateError('STATE_INVALID');
  if (parsed.data.exp <= now) throw new MetaOAuthStateError('STATE_EXPIRED');
  // Um `state` com validade maior que a emitida só sairia de quem tem o segredo; ainda assim, não aceitamos.
  if (parsed.data.exp > now + OAUTH_STATE_TTL_MS + 60_000) throw new MetaOAuthStateError('STATE_INVALID');
  return parsed.data;
};

/**
 * Nonces já usados (memória do processo, até a expiração do `state`). Uma segunda chegada do mesmo `state` — recarregar
 * o callback, replay — não cria outra autorização. Em várias réplicas a proteção é parcial, mas o `code` da Meta já é
 * de uso único e a autorização só serve ao mesmo tenant/usuário.
 */
const usedNonces = new Map<string, number>();

export const claimOAuthStateNonce = (payload: Pick<MetaOAuthStatePayload, 'nonce' | 'exp'>, now = Date.now()): boolean => {
  for (const [nonce, exp] of usedNonces) {
    if (exp <= now) usedNonces.delete(nonce);
  }
  if (usedNonces.has(payload.nonce)) return false;
  usedNonces.set(payload.nonce, payload.exp);
  return true;
};

/** Só para testes. */
export const resetOAuthStateNonces = () => usedNonces.clear();

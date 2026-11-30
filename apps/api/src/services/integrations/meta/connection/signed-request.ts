import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * `signed_request` dos callbacks de Deauthorize e Exclusão de dados da Meta:
 * base64url(assinatura) + "." + base64url(JSON), assinatura = HMAC-SHA256(segredo do app, parte JSON codificada).
 */

export type MetaSignedRequestPayload = {
  algorithm: string;
  user_id?: string;
  issued_at?: number;
  [key: string]: unknown;
};

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** Devolve o payload quando a assinatura confere (tempo constante); `null` em qualquer outro caso. */
export const parseMetaSignedRequest = (signedRequest: unknown, appSecret: string): MetaSignedRequestPayload | null => {
  if (typeof signedRequest !== 'string' || signedRequest.length === 0 || signedRequest.length > 8192) return null;
  const parts = signedRequest.split('.');
  if (parts.length !== 2) return null;
  const [encodedSignature, encodedPayload] = parts as [string, string];
  if (!BASE64URL.test(encodedSignature) || !BASE64URL.test(encodedPayload)) return null;

  const expected = createHmac('sha256', appSecret).update(encodedPayload).digest();
  const received = Buffer.from(encodedSignature, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as MetaSignedRequestPayload;
  if (typeof record.algorithm !== 'string' || record.algorithm.toUpperCase() !== 'HMAC-SHA256') return null;
  if (record.user_id !== undefined && typeof record.user_id !== 'string') {
    // A Meta manda string; número vira string para não perder dígitos em comparações.
    if (typeof record.user_id === 'number') record.user_id = String(record.user_id);
    else return null;
  }
  return record;
};

/** Para testes e ferramentas: gera um `signed_request` válido. */
export const buildMetaSignedRequest = (payload: Record<string, unknown>, appSecret: string): string => {
  const encodedPayload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', ...payload }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', appSecret).update(encodedPayload).digest('base64url');
  return `${signature}.${encodedPayload}`;
};

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { SIGNATURE_TOLERANCE_SECONDS } from './contract';

/**
 * Assinatura das requisições do Margens (contract.ts, "Transporte e assinatura"):
 *
 *   canonical = ['v1', timestamp, METHOD, pathWithQuery, sha256hex(rawBody)].join('\n')
 *   signature = 'v1=' + hex(HMAC-SHA256(secret, canonical))
 *
 * Só funções puras aqui; a busca da credencial e a resposta HTTP ficam em middleware/margens-signature.ts.
 */

const SIGNATURE_VERSION = 'v1';
const SIGNATURE_PATTERN = /^v1=[0-9a-f]{64}$/;
/** Segundos Unix em texto, sem sinal nem fração. */
const TIMESTAMP_PATTERN = /^\d{1,12}$/;

export type SignatureInput = {
  timestamp: string;
  method: string;
  pathWithQuery: string;
  rawBody: Buffer | string;
};

export const buildCanonicalString = ({ timestamp, method, pathWithQuery, rawBody }: SignatureInput): string =>
  [
    SIGNATURE_VERSION,
    timestamp,
    method.toUpperCase(),
    pathWithQuery,
    createHash('sha256').update(rawBody).digest('hex'),
  ].join('\n');

export const signMargensRequest = (secret: string, input: SignatureInput): string =>
  `${SIGNATURE_VERSION}=${createHmac('sha256', secret).update(buildCanonicalString(input)).digest('hex')}`;

/** Timestamp do cabeçalho em segundos, ou `null` quando não é um inteiro em texto. */
export const parseSignatureTimestamp = (value: string | null | undefined): number | null => {
  if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value)) {
    return null;
  }
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : null;
};

export const isWithinSignatureTolerance = (
  timestampSeconds: number,
  nowMs: number,
  toleranceSeconds: number = SIGNATURE_TOLERANCE_SECONDS
): boolean => Math.abs(nowMs / 1000 - timestampSeconds) <= toleranceSeconds;

/**
 * Confere a assinatura em tempo constante. O formato é conferido antes (não é segredo); a comparação dos 64
 * caracteres hex usa `timingSafeEqual` sobre buffers de mesmo tamanho.
 */
export const verifyMargensSignature = (secret: string, provided: string | null | undefined, input: SignatureInput): boolean => {
  const expected = Buffer.from(signMargensRequest(secret, input), 'utf8');
  if (typeof provided !== 'string' || !SIGNATURE_PATTERN.test(provided)) {
    return false;
  }
  const received = Buffer.from(provided, 'utf8');
  return received.length === expected.length && timingSafeEqual(received, expected);
};

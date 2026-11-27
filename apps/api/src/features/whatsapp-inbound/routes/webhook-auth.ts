import type { Request } from 'express';
import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { getWebhookApiKey, getWebhookSignatureSecret, isWebhookSignatureRequired } from '../../../config/whatsapp';
import { normalizeApiKey, readString } from '../utils/webhook-parsers';

/**
 * Autenticação do webhook do broker (docs/whatsapp-broker-contracts.md, "Broker → API"): chave em
 * `x-webhook-token`/`x-api-key`/`authorization`/`x-authorization` e, com `NODE_ENV=production` ou
 * `WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE=true`, HMAC-SHA256 do corpo bruto em `x-webhook-signature` (e aliases).
 *
 * Fica separada do controller porque também decide o rate limit: requisição autenticada não cai no limite apertado
 * por IP (o broker faz um POST por evento e reenvia o spool no boot); a não autenticada continua limitada. O
 * resultado é memorizado por requisição — o HMAC é calculado uma vez, mesmo consultado pelo limiter global, pelo
 * limiter do webhook e pela verificação.
 */

export type WebhookAuthFailureReason = 'not_configured' | 'invalid_api_key' | 'invalid_signature';

export type WebhookAuthResult = { ok: true } | { ok: false; reason: WebhookAuthFailureReason };

type RawBodyRequest = Request & { rawBody?: Buffer };

const results = new WeakMap<Request, WebhookAuthResult>();

const computeWebhookAuth = (req: RawBodyRequest): WebhookAuthResult => {
  const expectedApiKey = getWebhookApiKey();
  if (!expectedApiKey) {
    return { ok: false, reason: 'not_configured' };
  }

  const provided = normalizeApiKey(
    readString(req.header('x-webhook-token'), req.header('x-api-key'), req.header('authorization'), req.header('x-authorization'))
  );
  const expected = Buffer.from(expectedApiKey);
  const actual = Buffer.from(provided ?? '');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: 'invalid_api_key' };
  }

  if (isWebhookSignatureRequired() || process.env.NODE_ENV === 'production') {
    const secret = getWebhookSignatureSecret();
    const signature = readString(
      req.header('x-webhook-signature'),
      req.header('x-webhook-signature-sha256'),
      req.header('x-signature'),
      req.header('x-signature-sha256')
    )?.replace(/^sha256=/i, '');
    if (!secret || !signature || !/^[a-f0-9]{64}$/i.test(signature) || !req.rawBody) {
      return { ok: false, reason: 'invalid_signature' };
    }
    const signedBody = createHmac('sha256', secret).update(req.rawBody).digest();
    if (!timingSafeEqual(signedBody, Buffer.from(signature, 'hex'))) {
      return { ok: false, reason: 'invalid_signature' };
    }
  }

  return { ok: true };
};

/** Chave (e assinatura, quando exigida) válidas. Precisa do corpo bruto (`req.rawBody`) já lido. */
export const authenticateWhatsAppWebhookRequest = (req: Request): WebhookAuthResult => {
  const cached = results.get(req);
  if (cached) {
    return cached;
  }
  const result = computeWebhookAuth(req as RawBodyRequest);
  results.set(req, result);
  return result;
};

/** Rotas POST do webhook do broker (`/api/integrations/whatsapp/webhook` e o alias `/api/webhooks/whatsapp`). */
export const WHATSAPP_WEBHOOK_PATHS = ['/api/integrations/whatsapp/webhook', '/api/webhooks/whatsapp'] as const;

export const isWhatsAppWebhookPost = (req: Request): boolean => {
  if (req.method !== 'POST') {
    return false;
  }
  const path = (req.originalUrl ?? req.url ?? '').split('?')[0]?.replace(/\/+$/, '') ?? '';
  return (WHATSAPP_WEBHOOK_PATHS as readonly string[]).includes(path);
};

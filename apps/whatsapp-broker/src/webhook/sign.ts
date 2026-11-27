import { createHmac } from 'node:crypto';

/**
 * Assinatura do corpo do webhook: `sha256=<hex HMAC-SHA256(segredo, bytes exatos do corpo)>`.
 * A API (webhook-controller.ts) remove o prefixo `sha256=`, exige 64 dígitos hex e compara em tempo
 * constante com o HMAC calculado sobre `req.rawBody` — por isso assinamos exatamente a string enviada.
 */
export const signWebhookBody = (secret: string, body: string | Buffer): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

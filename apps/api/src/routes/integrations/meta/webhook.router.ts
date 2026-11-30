import { Router, type Request, type Response } from 'express';

import { getMetaConfig } from '../../../config/meta';
import { logger } from '../../../config/logger';
import { asyncHandler } from '../../../middleware/error-handler';
import { explodeMetaWebhookBody, verifyMetaSignature } from '../../../services/integrations/meta/webhook/events';
import { enqueueMetaWebhookEvents } from '../../../services/integrations/meta/webhook/store';

/**
 * Webhook único do app da Meta, montado em /api/webhooks/meta (público; docs/meta-channels.md § 6).
 *
 *   GET   desafio da verificação (hub.mode=subscribe + hub.verify_token = META_WEBHOOK_VERIFY_TOKEN → hub.challenge)
 *   POST  confere X-Hub-Signature-256 sobre o corpo bruto (req.rawBody, guardado em app/security.ts), explode o lote
 *         em eventos, grava em meta_webhook_events e responde 200. Nada é processado aqui: é o worker que processa.
 */
export const metaWebhookRouter: Router = Router();

const readQuery = (req: Request, key: string): string | null => {
  const value = req.query[key];
  return typeof value === 'string' ? value : null;
};

metaWebhookRouter.get('/', (req: Request, res: Response) => {
  const config = getMetaConfig();
  const mode = readQuery(req, 'hub.mode');
  const token = readQuery(req, 'hub.verify_token');
  const challenge = readQuery(req, 'hub.challenge');
  const expected = config?.webhookVerifyToken ?? null;

  if (mode === 'subscribe' && expected && token === expected && challenge !== null) {
    res.status(200).type('text/plain').send(challenge);
    return;
  }

  logger.warn('integrations.meta.webhook.verify_rejected', { mode, configured: Boolean(expected) });
  res.status(403).json({
    success: false,
    error: { code: 'META_WEBHOOK_VERIFY_FAILED', message: 'Token de verificação do webhook inválido.' },
  });
});

metaWebhookRouter.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const config = getMetaConfig();
    if (!config) {
      res.status(503).json({
        success: false,
        error: { code: 'META_NOT_CONFIGURED', message: 'A integração com a Meta não está configurada nesta instalação.' },
      });
      return;
    }

    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0);
    const signature = req.get('x-hub-signature-256');
    if (rawBody.length === 0 || !verifyMetaSignature(rawBody, signature, config.appSecret)) {
      logger.warn('integrations.meta.webhook.signature_invalid', { hasSignature: Boolean(signature), size: rawBody.length });
      res.status(401).json({
        success: false,
        error: { code: 'META_SIGNATURE_INVALID', message: 'Assinatura do webhook inválida.' },
      });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.status(400).json({ success: false, error: { code: 'INVALID_JSON', message: 'O corpo do webhook não é um JSON válido.' } });
      return;
    }

    const events = explodeMetaWebhookBody(body);
    // Falha ao gravar sobe como 500: a Meta reenvia o lote e o eventKey evita duplicar o que já entrou.
    const inserted = events.length > 0 ? await enqueueMetaWebhookEvents(events) : 0;
    if (events.length > 0) {
      logger.info('integrations.meta.webhook.received', {
        object: (body as { object?: unknown }).object,
        events: events.length,
        inserted,
      });
    }
    res.status(200).json({ received: true });
  })
);

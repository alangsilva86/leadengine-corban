import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';
import { WhatsAppTransportError } from '@ticketz/wa-contracts';
import { z } from 'zod';

import { prisma } from '../../lib/prisma';
import { authMiddleware, requireTenant } from '../../middleware/auth';
import { asyncHandler } from '../../middleware/error-handler';
import { requireRoles } from '../../middleware/policies';
import {
  acceptWebhookMessage, PRIORITY, WebhookDeliveryError, webhookOutboxSummary,
} from '../../services/integrations/whatsapp-webhook/outbox';
import { respondWithValidationError } from '../../utils/http-validation';
import { transportErrorResponse } from './whatsapp.messages';

const credentialPath = '/:instanceId/webhook-credential';
const admin = [authMiddleware, requireTenant, requireRoles('ADMIN')];
const tokenPattern = /^Bearer (wa_hook_[0-9a-f]{64})$/i;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const webhookMessageSchema = z.object({
  to: z.string().trim().min(1).max(64),
  text: z.string().trim().min(1).max(4096),
  eventId: z.string().trim().min(1).max(200),
  // Ordem de saída quando o número não pode enviar na hora: "high" para quem aceitou a oferta na ligação.
  priority: z.enum(['high', 'normal', 'low']).default('normal'),
  // `false` desliga o passo sem mexer no fluxo da URA (editor de roteiros do LeadEngine): nada é enviado.
  enabled: z.boolean().default(true),
}).strict();

const readOwnedInstance = async (req: Request) => {
  const instanceId = req.params.instanceId;
  if (!instanceId) throw new NotFoundError('WhatsAppInstance', '');
  const instance = await prisma.whatsAppInstance.findFirst({
    where: { id: instanceId, tenantId: req.user!.tenantId },
    select: {
      id: true,
      connected: true,
      phoneNumber: true,
      webhookCredential: { select: { id: true, phoneNumber: true, createdAt: true } },
    },
  });
  if (!instance) throw new NotFoundError('WhatsAppInstance', instanceId);
  return instance;
};

export const whatsappWebhookRouter: Router = Router();

whatsappWebhookRouter.get(credentialPath, ...admin, asyncHandler(async (req: Request, res: Response) => {
  const instance = await readOwnedInstance(req);
  const credential = instance.webhookCredential;
  res.set('Cache-Control', 'no-store').json({
    success: true,
    data: {
      canGenerate: Boolean(instance.connected && instance.phoneNumber),
      credential: credential && {
        id: credential.id,
        createdAt: credential.createdAt,
        numberChanged: credential.phoneNumber !== instance.phoneNumber,
      },
      // O que a URA pediu nas últimas 24 h: enviado, esperando a vez, recusado e vencido (com os motivos).
      queue: credential ? await webhookOutboxSummary(instance.id) : null,
    },
  });
}));

whatsappWebhookRouter.post(credentialPath, ...admin, asyncHandler(async (req: Request, res: Response) => {
  const instance = await readOwnedInstance(req);
  const phoneNumber = instance.phoneNumber;
  if (!instance.connected || !phoneNumber) {
    res.status(409).json({ success: false, error: { code: 'INSTANCE_DISCONNECTED', message: 'Conecte este WhatsApp para gerar o token.' } });
    return;
  }

  const token = `wa_hook_${randomBytes(32).toString('hex')}`;
  const id = randomUUID();
  const result = await prisma.whatsAppWebhookCredential.createMany({
    data: { id, instanceId: instance.id, phoneNumber, tokenHash: sha256(token) },
    skipDuplicates: true,
  });
  if (result.count === 0) {
    res.status(409).json({ success: false, error: { code: 'WEBHOOK_CREDENTIAL_EXISTS', message: 'Já existe um token para este WhatsApp. Revogue-o para gerar outro.' } });
    return;
  }

  res.set('Cache-Control', 'no-store').status(201).json({ success: true, data: { id, token } });
}));

whatsappWebhookRouter.delete(`${credentialPath}/:credentialId`, ...admin, asyncHandler(async (req: Request, res: Response) => {
  const credentialId = req.params.credentialId;
  if (!credentialId) throw new NotFoundError('WhatsAppWebhookCredential', '');
  const instance = await readOwnedInstance(req);
  await prisma.whatsAppWebhookCredential.deleteMany({
    where: { id: credentialId, instanceId: instance.id, instance: { tenantId: req.user!.tenantId } },
  });
  res.status(204).end();
}));

whatsappWebhookRouter.post('/:instanceId/webhook', asyncHandler(async (req: Request, res: Response) => {
  const instanceId = req.params.instanceId;
  const token = tokenPattern.exec(req.get('Authorization') ?? '')?.[1];
  const credential = token && instanceId && await prisma.whatsAppWebhookCredential.findUnique({
    where: { instanceId, tokenHash: sha256(token) },
    select: { id: true, phoneNumber: true, instance: { select: { tenantId: true } } },
  });
  const tenant = credential && await prisma.tenant.findUnique({
    where: { id: credential.instance.tenantId, isActive: true },
    select: { id: true },
  });
  if (!credential || !tenant) {
    res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Token de webhook inválido ou ausente.' } });
    return;
  }

  const parsed = webhookMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    respondWithValidationError(res, parsed.error.issues);
    return;
  }

  const { to, text, eventId, priority, enabled } = parsed.data;
  if (!enabled) {
    res.status(202).json({ success: true, data: { queued: false, status: 'SKIPPED', retryAt: null } });
    return;
  }
  const eventKey = `wa-hook:${sha256(JSON.stringify([instanceId, eventId]))}`;
  // Mesma validação de telefone e conteúdo dos outros envios por instância, antes de enviar ou guardar.
  const { SendByInstanceSchema } = await import('@ticketz/contracts');
  const message = SendByInstanceSchema.safeParse({ to, payload: { type: 'text', text }, idempotencyKey: eventKey });
  if (!message.success) {
    respondWithValidationError(res, message.error.issues);
    return;
  }
  try {
    const result = await acceptWebhookMessage({
      tenantId: tenant.id,
      instanceId,
      credentialId: credential.id,
      phoneNumber: credential.phoneNumber,
      to: message.data.to,
      text,
      eventKey,
    }, PRIORITY[priority]);
    if (result.status === 'sent') {
      res.status(202).json(result.response);
      return;
    }
    // Guardada: sai sozinha quando o número puder enviar (ritmo, horário, teto do dia), passando de novo pela política.
    const state = result.status === 'queued' ? 'PENDING' : result.state;
    res.status(202).json({
      success: true,
      data: { queued: state === 'PENDING', status: state, retryAt: result.retryAt?.toISOString() ?? null },
    });
  } catch (error) {
    if (error instanceof WebhookDeliveryError) {
      res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof WhatsAppTransportError) {
      const failure = transportErrorResponse(error);
      res.status(failure.status).json({ success: false, error: { code: failure.code, message: failure.message, details: failure.details } });
      return;
    }
    throw error;
  }
}));

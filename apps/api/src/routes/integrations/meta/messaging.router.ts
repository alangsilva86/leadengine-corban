import { Router, type Request, type Response } from 'express';
import { findTicketById } from '@ticketz/storage';

import { getMetaConfig } from '../../../config/meta';
import { asyncHandler } from '../../../middleware/error-handler';
import { prisma } from '../../../lib/prisma';
import { resolveRequestTenantId } from '../../../services/tenant-service';
import { readTicketMeta } from '../../../services/integrations/meta/messaging/ticket-meta';
import { computeMetaWindow } from '../../../services/integrations/meta/messaging/window';

/**
 * Inbox dos canais da Meta (docs/meta-channels.md § 5.3), montado em /api/integrations/meta (sessão + tenant).
 *
 *   GET /tickets/:ticketId/window   estado da janela de resposta para o composer
 */
export const metaMessagingRouter: Router = Router();

metaMessagingRouter.get(
  '/tickets/:ticketId/window',
  asyncHandler(async (req: Request, res: Response) => {
    const tenantId = resolveRequestTenantId(req);
    const ticketId = String(req.params.ticketId ?? '').trim();
    const ticket = ticketId ? await findTicketById(tenantId, ticketId) : null;
    if (!ticket) {
      res.status(404).json({ success: false, error: { code: 'TICKET_NOT_FOUND', message: 'Conversa não encontrada.' } });
      return;
    }

    const meta = readTicketMeta(ticket.metadata);
    if ((ticket.channel !== 'MESSENGER' && ticket.channel !== 'INSTAGRAM') || !meta) {
      res.status(400).json({
        success: false,
        error: { code: 'META_CHANNEL_REQUIRED', message: 'Esta conversa não é do Messenger nem do Instagram.' },
      });
      return;
    }

    const identity = await prisma.contactSocialIdentity.findUnique({
      where: {
        channel_assetExternalId_scopedId: {
          channel: meta.channel,
          assetExternalId: meta.assetExternalId,
          scopedId: meta.scopedId,
        },
      },
      select: { lastInboundAt: true, referral: true, referralAt: true },
    });

    const window = computeMetaWindow({
      channel: meta.channel,
      lastInboundAt: identity?.lastInboundAt ?? null,
      referral: identity?.referral ?? null,
      referralAt: identity?.referralAt ?? null,
      humanAgentEnabled: getMetaConfig()?.humanAgentEnabled ?? false,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: window });
  })
);

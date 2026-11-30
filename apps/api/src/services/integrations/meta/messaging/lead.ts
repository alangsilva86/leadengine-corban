import type { Prisma } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { leadLastContactGauge } from '../../../../lib/metrics';
import { prisma } from '../../../../lib/prisma';
import { emitToTenant, emitToTicket } from '../../../../lib/socket-registry';
import type { Message } from '../../../../types/tickets';
import { channelLabel } from './ticket-meta';
import type { MetaMessagingChannel } from './window';

/**
 * Lead da conversa do Messenger/Instagram, como features/whatsapp-inbound/services/inbound-lead/lead-service.ts:
 * upsert por contato (`source` SOCIAL_MEDIA, ou PAID_ADS quando a conversa veio de anúncio — só na criação),
 * `lastContactAt`, uma LeadActivity por mensagem (idempotente pelo messageId) e `leads.updated`/`leadActivities.new`.
 *
 * O enum LeadActivityType não tem tipo próprio para Messenger/Instagram: usamos CONTACTED com `metadata.channel`.
 */
export const upsertLeadFromMetaInbound = async ({
  tenantId,
  contactId,
  ticketId,
  channel,
  fromAd,
  message,
}: {
  tenantId: string;
  contactId: string;
  ticketId: string;
  channel: MetaMessagingChannel;
  fromAd: boolean;
  message: Message;
}) => {
  const lastContactAt = message.createdAt instanceof Date ? message.createdAt : new Date();
  const lead = await prisma.lead.upsert({
    where: { tenantId_contactId: { tenantId, contactId } },
    update: { lastContactAt },
    create: { tenantId, contactId, status: 'NEW', source: fromAd ? 'PAID_ADS' : 'SOCIAL_MEDIA', lastContactAt },
  });
  leadLastContactGauge.set({ tenantId, leadId: lead.id }, lastContactAt.getTime());

  const existing = await prisma.leadActivity.findFirst({
    where: { tenantId, leadId: lead.id, metadata: { path: ['messageId'], equals: message.id } },
  });
  if (existing) return { lead, leadActivity: existing };

  const preview = typeof message.content === 'string' && message.content.trim() ? message.content.trim().slice(0, 140) : null;
  const metadata: Record<string, unknown> = {
    ticketId,
    channel,
    providerMessageId: message.externalId ?? null,
    messageId: message.id,
    contactId,
    direction: message.direction,
    ...(preview ? { preview } : {}),
    ...(fromAd ? { fromAd: true } : {}),
  };
  const leadActivity = await prisma.leadActivity.create({
    data: {
      tenantId,
      leadId: lead.id,
      type: 'CONTACTED',
      title: `Mensagem recebida pelo ${channelLabel(channel)}`,
      metadata: metadata as Prisma.InputJsonValue,
      occurredAt: lastContactAt,
    },
  });

  const envelope = { tenantId, ticketId, instanceId: null, providerMessageId: message.externalId ?? null, message, lead, leadActivity };
  try {
    emitToTenant(tenantId, 'leads.updated', envelope);
    emitToTicket(ticketId, 'leads.updated', envelope);
    emitToTenant(tenantId, 'leadActivities.new', envelope);
    emitToTicket(ticketId, 'leadActivities.new', envelope);
  } catch (error) {
    logger.warn('integrations.meta.lead.realtime_failed', {
      tenantId,
      ticketId,
      leadId: lead.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { lead, leadActivity };
};

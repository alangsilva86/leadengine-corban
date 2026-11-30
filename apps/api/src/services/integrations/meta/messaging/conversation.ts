import { Prisma, type ContactSocialIdentity, type MetaAsset } from '@prisma/client';
import { NotFoundError } from '@ticketz/core';
import {
  createTicket as storageCreateTicket,
  findTicketsByContact,
  updateTicket as storageUpdateTicket,
} from '@ticketz/storage';

import { getMetaConfig } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import type { Ticket } from '../../../../types/tickets';
import { getDefaultQueueId } from '../../../../features/whatsapp-inbound/services/provisioning';
import { OPEN_STATUSES } from '../../../tickets/constants';
import { buildTicketRealtimeEnvelope, emitTicketEvent, emitTicketRealtimeEnvelope } from '../../../tickets/shared/realtime';
import { getAssetAccessToken } from '../connection';
import { createMetaGraphClient, type GraphFetch } from '../graph-client';
import { channelLabel, isRecord, readTicketMeta, type TicketMetaMetadata } from './ticket-meta';
import type { MetaMessagingChannel } from './window';

/**
 * Contato, identidade social e ticket de uma conversa do Messenger/Instagram (docs/meta-channels.md § 4 e § 6).
 *
 *   identidade  ContactSocialIdentity (channel, assetExternalId, scopedId) — PSID por Página / IGSID por conta
 *   contato     novo a cada identidade nova (não há telefone/e-mail para casar); nome do perfil, melhor esforço
 *   ticket      um aberto por contato E por canal/ativo; cria direto no storage, sem a regra "um ticket aberto por
 *               contato" do WhatsApp (services/tickets/mutations/lifecycle.ts), emitindo os mesmos eventos
 */

export type MetaProfile = { displayName: string; firstName: string | null; lastName: string | null; username: string | null; pictureUrl: string | null };

const readString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

export const fallbackDisplayName = (channel: MetaMessagingChannel, username: string | null) =>
  username ? `@${username.replace(/^@/, '')}` : channel === 'INSTAGRAM' ? 'Cliente do Instagram' : 'Cliente do Messenger';

/**
 * Perfil público do cliente (Business Asset User Profile Access). Melhor esforço: sem permissão, sem token ou com a
 * Meta fora do ar devolve o nome genérico.
 */
export const fetchMetaProfile = async (
  asset: MetaAsset,
  channel: MetaMessagingChannel,
  scopedId: string,
  fetchImpl?: GraphFetch
): Promise<MetaProfile> => {
  const fallback: MetaProfile = { displayName: fallbackDisplayName(channel, null), firstName: null, lastName: null, username: null, pictureUrl: null };
  const config = getMetaConfig();
  if (!config) return fallback;
  try {
    const client = createMetaGraphClient({ config, ...(fetchImpl ? { fetchImpl } : {}) });
    const accessToken = getAssetAccessToken(asset);
    if (channel === 'INSTAGRAM') {
      const profile = await client.request<Record<string, unknown>>(scopedId, {
        accessToken,
        query: { fields: 'name,username,profile_pic' },
        context: 'profile',
        timeoutMs: 8000,
      });
      const username = readString(profile['username']);
      const name = readString(profile['name']);
      return {
        displayName: name ?? fallbackDisplayName(channel, username),
        firstName: null,
        lastName: null,
        username,
        pictureUrl: readString(profile['profile_pic']),
      };
    }
    const profile = await client.request<Record<string, unknown>>(scopedId, {
      accessToken,
      query: { fields: 'first_name,last_name,profile_pic' },
      context: 'profile',
      timeoutMs: 8000,
    });
    const firstName = readString(profile['first_name']);
    const lastName = readString(profile['last_name']);
    const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
    return {
      displayName: fullName || fallback.displayName,
      firstName,
      lastName,
      username: null,
      pictureUrl: readString(profile['profile_pic']),
    };
  } catch (error) {
    logger.info('integrations.meta.profile.unavailable', {
      assetId: asset.id,
      channel,
      error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
    });
    return fallback;
  }
};

export const findSocialIdentity = (channel: MetaMessagingChannel, assetExternalId: string, scopedId: string) =>
  prisma.contactSocialIdentity.findUnique({
    where: { channel_assetExternalId_scopedId: { channel, assetExternalId, scopedId } },
  });

/** Identidade existente, ou contato + identidade novos (numa transação; corrida resolvida pelo índice único). */
export const ensureSocialIdentity = async ({
  asset,
  channel,
  scopedId,
  occurredAt,
  fetchImpl,
}: {
  asset: MetaAsset;
  channel: MetaMessagingChannel;
  scopedId: string;
  occurredAt: Date;
  fetchImpl?: GraphFetch;
}): Promise<{ identity: ContactSocialIdentity; created: boolean }> => {
  const existing = await findSocialIdentity(channel, asset.externalId, scopedId);
  if (existing) return { identity: existing, created: false };

  const profile = await fetchMetaProfile(asset, channel, scopedId, fetchImpl);
  const source = channel === 'INSTAGRAM' ? 'instagram' : 'messenger';

  try {
    const identity = await prisma.$transaction(async (tx) => {
      const contact = await tx.contact.create({
        data: {
          tenantId: asset.tenantId,
          fullName: profile.displayName,
          displayName: profile.displayName,
          ...(profile.firstName ? { firstName: profile.firstName } : {}),
          ...(profile.lastName ? { lastName: profile.lastName } : {}),
          ...(profile.pictureUrl ? { avatar: profile.pictureUrl } : {}),
          source: 'CHAT',
          customFields: {
            source,
            lastInboundChannel: source,
            ...(profile.username ? { instagramUsername: profile.username } : {}),
          } as Prisma.InputJsonValue,
          lastInteractionAt: occurredAt,
          lastActivityAt: occurredAt,
        },
        select: { id: true },
      });
      return tx.contactSocialIdentity.create({
        data: {
          tenantId: asset.tenantId,
          contactId: contact.id,
          channel,
          assetExternalId: asset.externalId,
          scopedId,
          username: profile.username,
          displayName: profile.displayName,
          profilePicUrl: profile.pictureUrl,
        },
      });
    });
    return { identity, created: true };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const raced = await findSocialIdentity(channel, asset.externalId, scopedId);
      if (raced) return { identity: raced, created: false };
    }
    throw error;
  }
};

export const buildTicketMeta = (
  asset: MetaAsset,
  identity: ContactSocialIdentity,
  channel: MetaMessagingChannel,
  referral: Record<string, unknown> | null
): TicketMetaMetadata => ({
  channel,
  assetId: asset.id,
  assetExternalId: asset.externalId,
  pageId: asset.pageId,
  scopedId: identity.scopedId,
  username: identity.username ? `@${identity.username.replace(/^@/, '')}` : null,
  ...assetDisplay(asset),
  referral,
});

/** Dados do NOSSO ativo para o "via @conta" do Inbox (atendentes não leem /meta/status). */
const assetDisplay = (asset: MetaAsset): Pick<TicketMetaMetadata, 'assetName' | 'assetUsername' | 'assetPictureUrl'> => ({
  assetName: asset.name ?? null,
  assetUsername: asset.kind === 'INSTAGRAM_ACCOUNT' && asset.username ? `@${asset.username.replace(/^@/, '')}` : null,
  assetPictureUrl: asset.pictureUrl ?? null,
});

export const findOpenMetaTicket = async (
  tenantId: string,
  contactId: string,
  channel: MetaMessagingChannel,
  assetExternalId: string
): Promise<Ticket | null> => {
  const tickets = await findTicketsByContact(tenantId, contactId);
  const candidates = tickets
    .filter(
      (ticket) =>
        ticket.channel === channel &&
        OPEN_STATUSES.has(ticket.status) &&
        readTicketMeta(ticket.metadata)?.assetExternalId === assetExternalId
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return candidates[0] ?? null;
};

/**
 * Atualiza ticket.metadata.meta com os dados atuais do ativo (nome/@/foto) e, quando informado, o anúncio (o cartão do
 * anúncio no topo da conversa). Só grava se algo mudou.
 */
export const refreshTicketMeta = async (
  asset: MetaAsset,
  identity: ContactSocialIdentity,
  channel: MetaMessagingChannel,
  ticket: Ticket,
  referral?: Record<string, unknown>
): Promise<Ticket> => {
  const current = readTicketMeta(ticket.metadata) ?? buildTicketMeta(asset, identity, channel, null);
  const next: TicketMetaMetadata = { ...current, ...assetDisplay(asset), ...(referral ? { referral } : {}) };
  const currentRaw = isRecord(ticket.metadata['meta']) ? ticket.metadata['meta'] : {};
  const unchanged = Object.entries(next).every(
    ([key, value]) => JSON.stringify(currentRaw[key] ?? null) === JSON.stringify(value ?? null)
  );
  if (unchanged) return ticket;
  const updated = await storageUpdateTicket(asset.tenantId, ticket.id, { metadata: { ...ticket.metadata, meta: next } });
  return updated ?? ticket;
};

export const setTicketReferral = (
  asset: MetaAsset,
  identity: ContactSocialIdentity,
  channel: MetaMessagingChannel,
  ticket: Ticket,
  referral: Record<string, unknown>
): Promise<Ticket> => refreshTicketMeta(asset, identity, channel, ticket, referral);

/** Mesmos eventos de services/tickets/mutations/lifecycle.ts → createTicket. */
const emitTicketCreated = (tenantId: string, ticket: Ticket) => {
  emitTicketEvent(tenantId, ticket.id, 'ticket.created', ticket, ticket.userId ?? null);
  emitTicketRealtimeEnvelope(
    tenantId,
    ticket,
    buildTicketRealtimeEnvelope({ tenantId, ticket, instanceId: null }),
    ticket.userId ?? null
  );
};

/**
 * Ticket aberto da conversa (contato + canal + ativo), ou um novo na fila do ativo (ou na fila padrão do tenant).
 * `referral` (anúncio que veio neste evento) atualiza o ticket aberto ou entra no novo; `initialReferral` (anúncio
 * recente guardado na identidade) só entra num ticket novo.
 */
export const ensureMetaTicket = async ({
  asset,
  identity,
  channel,
  referral,
  initialReferral = null,
}: {
  asset: MetaAsset;
  identity: ContactSocialIdentity;
  channel: MetaMessagingChannel;
  referral: Record<string, unknown> | null;
  initialReferral?: Record<string, unknown> | null;
}): Promise<{ ticket: Ticket; created: boolean }> => {
  const tenantId = asset.tenantId;
  const open = await findOpenMetaTicket(tenantId, identity.contactId, channel, asset.externalId);
  if (open) {
    return { ticket: await refreshTicketMeta(asset, identity, channel, open, referral ?? undefined), created: false };
  }

  const meta = buildTicketMeta(asset, identity, channel, referral ?? initialReferral);
  const subjectName = identity.displayName ?? fallbackDisplayName(channel, identity.username);
  const createWithQueue = (queueId: string) =>
    storageCreateTicket({
      tenantId,
      contactId: identity.contactId,
      queueId,
      channel,
      priority: 'NORMAL',
      subject: `${channelLabel(channel)} — ${subjectName}`,
      tags: [channel === 'INSTAGRAM' ? 'instagram' : 'messenger', 'inbound'],
      metadata: { meta },
    });

  let ticket: Ticket | null = null;
  if (asset.queueId) {
    try {
      ticket = await createWithQueue(asset.queueId);
    } catch (error) {
      // Fila do ativo apagada/desativada: cai na fila padrão do tenant.
      if (!(error instanceof NotFoundError)) throw error;
      logger.warn('integrations.meta.ticket.asset_queue_missing', { tenantId, assetId: asset.id, queueId: asset.queueId });
    }
  }
  if (!ticket) {
    const queueId = await getDefaultQueueId(tenantId);
    if (!queueId) throw new Error('Nenhuma fila disponível para a conversa da Meta');
    ticket = await createWithQueue(queueId);
  }

  emitTicketCreated(tenantId, ticket);
  logger.info('integrations.meta.ticket.created', { tenantId, ticketId: ticket.id, channel, assetId: asset.id });
  return { ticket, created: true };
};

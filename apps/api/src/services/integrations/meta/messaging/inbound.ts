import type { ContactSocialIdentity, MetaAsset, Prisma } from '@prisma/client';
import { findMessageByExternalId, updateMessage as storageUpdateMessage } from '@ticketz/storage';

import { getMetaConfig } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import type { Message, MessageType } from '../../../../types/tickets';
import { emitMessageUpdatedEvents, sendMessage } from '../../../ticket-service';
import type { GraphFetch } from '../graph-client';
import type { MetaMessagingAttachment, MetaMessagingEvent, MetaReferral } from '../webhook/events';
import { normalizeMetaTimestamp } from '../webhook/events';
import { ensureMetaTicket, ensureSocialIdentity, findOpenMetaTicket, findSocialIdentity, setTicketReferral } from './conversation';
import { upsertLeadFromMetaInbound } from './lead';
import { storeMetaMedia } from './media';
import { channelForAssetKind, isRecord } from './ticket-meta';
import { isAdReferral, META_AD_WINDOW_HOURS, type MetaMessagingChannel } from './window';

/**
 * Processador dos eventos de mensagens do Messenger/Instagram (docs/meta-channels.md § 6 "Mensagem recebida"),
 * chamado pelo worker do webhook com o ativo já resolvido. Idempotente: o worker pode repetir um evento.
 *
 *   message            identidade → contato → ticket (§ 4) → mensagem INBOUND (externalId = mid) → lead → lastInboundAt
 *   message (is_echo)  eco do nosso envio: só concilia; eco de resposta dada fora do LeadEngine (Business Suite):
 *                      mensagem OUTBOUND sem despacho
 *   message.is_deleted metadata.deleted na mensagem
 *   postback           vira mensagem INBOUND com o título do botão
 *   read / delivery    status READ / DELIVERED das nossas mensagens enviadas na conversa
 *   reaction           metadata.meta.reactions da mensagem (melhor esforço)
 *   referral           anúncio/link m.me numa conversa existente: identidade e ticket aberto
 *
 * Sem IA e sem opt-out de outreach nesses canais.
 */

export type MetaMessagingResult = 'processed' | 'ignored';

export type MetaMessagingInput = {
  asset: MetaAsset;
  event: MetaMessagingEvent;
  occurredAt: Date;
  fetchImpl?: GraphFetch;
};

/** Erro que pede nova tentativa ao worker (ex.: eco que chegou antes de gravarmos o message_id do envio). */
export class MetaRetryLaterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaRetryLaterError';
  }
}

export type NormalizedReferral = {
  source: string | null;
  type: string | null;
  adId: string | null;
  adTitle: string | null;
  photoUrl: string | null;
  videoUrl: string | null;
  postId: string | null;
  ref: string | null;
};

const str = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
};

export const normalizeReferral = (raw: MetaReferral | null | undefined): NormalizedReferral | null => {
  if (!raw || typeof raw !== 'object') return null;
  const context = raw.ads_context_data ?? {};
  const referral: NormalizedReferral = {
    source: str(raw.source),
    type: str(raw.type),
    adId: str(raw.ad_id),
    adTitle: str(context.ad_title),
    photoUrl: str(context.photo_url),
    videoUrl: str(context.video_url),
    postId: str(context.post_id),
    ref: str(raw.ref),
  };
  return Object.values(referral).some((value) => value !== null) ? referral : null;
};

type InboundContent = {
  type: MessageType;
  content: string;
  media: { url: string; fileName: string | null; kind: string } | null;
  meta: Record<string, unknown>;
};

const MEDIA_TYPES: Record<string, { type: MessageType; label: string }> = {
  image: { type: 'IMAGE', label: '[Imagem]' },
  video: { type: 'VIDEO', label: '[Vídeo]' },
  audio: { type: 'AUDIO', label: '[Áudio]' },
  file: { type: 'DOCUMENT', label: '[Arquivo]' },
};

const describeAttachment = (attachment: MetaMessagingAttachment): { text: string; extra: Record<string, unknown> } => {
  const payload = isRecord(attachment.payload) ? attachment.payload : {};
  const url = str(payload['url']) ?? str(attachment.url);
  const title = str(payload['title']) ?? str(attachment.title);
  switch (attachment.type) {
    case 'share':
      return { text: ['Compartilhou uma publicação', title, url].filter(Boolean).join('\n'), extra: { share: { url, title } } };
    case 'story_mention':
      return { text: 'Mencionou você em um story', extra: { storyMention: { url } } };
    case 'ig_reel':
    case 'reel':
      return {
        text: ['Compartilhou um reel', title].filter(Boolean).join(': '),
        extra: { reel: { url, title, reelVideoId: str(payload['reel_video_id']) } },
      };
    case 'ig_post':
      return { text: ['Compartilhou uma publicação', title].filter(Boolean).join(': '), extra: { share: { url, title } } };
    case 'location':
      return { text: 'Enviou uma localização', extra: { location: payload['coordinates'] ?? null } };
    case 'fallback':
    case 'template':
      return { text: [title, url].filter(Boolean).join('\n') || 'Mensagem sem texto', extra: { attachment: { type: attachment.type, url, title } } };
    default:
      return { text: 'Anexo que o LeadEngine ainda não mostra', extra: { attachment: { type: attachment.type ?? null } } };
  }
};

export const buildInboundContent = (event: MetaMessagingEvent): InboundContent => {
  const message = event.message;
  const postback = event.postback;
  if (!message && postback) {
    return {
      type: 'TEXT',
      content: str(postback.title) ?? str(postback.payload) ?? 'Clicou em um botão',
      media: null,
      meta: { postback: { title: str(postback.title), payload: str(postback.payload) } },
    };
  }

  const text = str(message?.text);
  const attachments = Array.isArray(message?.attachments) ? message!.attachments : [];
  const meta: Record<string, unknown> = {};
  if (message?.quick_reply?.payload) meta['quickReply'] = { payload: message.quick_reply.payload };
  if (message?.reply_to?.story) meta['storyReply'] = { id: str(message.reply_to.story.id), url: str(message.reply_to.story.url) };
  if (message?.is_unsupported) meta['unsupported'] = true;
  // Só o primeiro anexo vira a mídia da mensagem; os demais ficam listados em metadata.meta.attachments.
  if (attachments.length > 1) {
    meta['attachments'] = attachments.map((attachment) => ({
      type: attachment.type ?? null,
      url: isRecord(attachment.payload) ? str(attachment.payload['url']) : null,
    }));
  }

  const first = attachments[0];
  if (first) {
    const mediaType = first.type ? MEDIA_TYPES[first.type] : undefined;
    const payload = isRecord(first.payload) ? first.payload : {};
    const url = str(payload['url']);
    if (mediaType && url) {
      if (payload['sticker_id'] !== undefined) meta['sticker'] = { id: str(payload['sticker_id']) };
      return {
        type: mediaType.type,
        content: text ?? mediaType.label,
        media: { url, fileName: str(payload['name']) ?? str(first.title), kind: first.type ?? 'file' },
        meta,
      };
    }
    const described = describeAttachment(first);
    return { type: 'TEXT', content: text ? `${text}\n\n${described.text}` : described.text, media: null, meta: { ...meta, ...described.extra } };
  }

  if (message?.is_unsupported) {
    return { type: 'TEXT', content: text ?? 'Mensagem que o LeadEngine ainda não mostra', media: null, meta };
  }
  return { type: 'TEXT', content: text ?? '[Mensagem]', media: null, meta };
};

const recentIdentityReferral = (identity: ContactSocialIdentity, now: Date): Record<string, unknown> | null => {
  if (!isRecord(identity.referral) || !identity.referralAt) return null;
  return now.getTime() - identity.referralAt.getTime() <= META_AD_WINDOW_HOURS * 60 * 60 * 1000 ? identity.referral : null;
};

const updateIdentity = async (identity: ContactSocialIdentity, data: Prisma.ContactSocialIdentityUpdateInput) =>
  prisma.contactSocialIdentity.update({ where: { id: identity.id }, data });

/** Grava a mensagem (INBOUND, ou OUTBOUND de eco) com a mídia já baixada. Devolve a existente se o mid já entrou. */
const persistMessage = async ({
  asset,
  channel,
  identity,
  ticketId,
  direction,
  mid,
  event,
  occurredAt,
  referral,
  extraMeta,
  fetchImpl,
}: {
  asset: MetaAsset;
  channel: MetaMessagingChannel;
  identity: ContactSocialIdentity;
  ticketId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  mid: string;
  event: MetaMessagingEvent;
  occurredAt: Date;
  referral: NormalizedReferral | null;
  extraMeta?: Record<string, unknown>;
  fetchImpl?: GraphFetch;
}): Promise<{ message: Message; created: boolean }> => {
  const existing = await findMessageByExternalId(asset.tenantId, mid);
  if (existing) return { message: existing, created: false };

  const content = buildInboundContent(event);
  const metadata: Record<string, unknown> = {
    externalId: mid,
    receivedAt: occurredAt.toISOString(),
    meta: {
      channel,
      assetId: asset.id,
      assetExternalId: asset.externalId,
      scopedId: identity.scopedId,
      mid,
      ...content.meta,
      ...(referral ? { referral } : {}),
      ...(extraMeta ?? {}),
    },
  };

  let mediaUrl: string | undefined;
  let mediaMimeType: string | undefined;
  let mediaFileName: string | undefined;
  if (content.media) {
    const stored = await storeMetaMedia({
      url: content.media.url,
      tenantId: asset.tenantId,
      assetExternalId: asset.externalId,
      scopedId: identity.scopedId,
      messageId: mid,
      fileName: content.media.fileName,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    if (stored.ok) {
      mediaUrl = stored.mediaUrl;
      if (stored.mimeType) mediaMimeType = stored.mimeType;
      if (content.media.fileName) mediaFileName = content.media.fileName;
      metadata['media'] = {
        url: stored.mediaUrl,
        urlExpiresInSeconds: stored.expiresInSeconds,
        ...(stored.mimeType ? { mimetype: stored.mimeType } : {}),
        size: stored.size,
        ...(content.media.fileName ? { fileName: content.media.fileName } : {}),
      };
    } else {
      metadata['media'] = { unavailable: true, reason: stored.reason, kind: content.media.kind };
      logger.warn('integrations.meta.media.unavailable', { tenantId: asset.tenantId, assetId: asset.id, reason: stored.reason });
    }
  }

  let quotedMessageId: string | undefined;
  const replyToMid = str(event.message?.reply_to?.mid);
  if (replyToMid) {
    const quoted = await findMessageByExternalId(asset.tenantId, replyToMid);
    if (quoted && quoted.ticketId === ticketId) quotedMessageId = quoted.id;
  }

  const message = await sendMessage(asset.tenantId, undefined, {
    ticketId,
    direction,
    externalId: mid,
    type: content.type,
    content: content.content,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(mediaMimeType ? { mediaMimeType } : {}),
    ...(mediaFileName ? { mediaFileName } : {}),
    ...(quotedMessageId ? { quotedMessageId } : {}),
    metadata,
  });
  return { message, created: true };
};

const handleInboundMessage = async ({ asset, event, occurredAt, fetchImpl }: MetaMessagingInput): Promise<MetaMessagingResult> => {
  const channel = channelForAssetKind(asset.kind);
  const scopedId = str(event.sender?.id);
  const mid = str(event.message?.mid) ?? str(event.postback?.mid) ?? (scopedId && event.postback ? `postback:${scopedId}:${occurredAt.getTime()}` : null);
  if (!scopedId || !mid || scopedId === asset.externalId) return 'ignored';

  const { identity } = await ensureSocialIdentity({ asset, channel, scopedId, occurredAt, ...(fetchImpl ? { fetchImpl } : {}) });
  const eventReferral = normalizeReferral(event.message?.referral ?? event.postback?.referral ?? event.referral ?? null);
  // Sem referral no evento, um ticket novo herda o anúncio recente da identidade (messaging_referrals anterior).
  const inheritedReferral = eventReferral ? null : recentIdentityReferral(identity, occurredAt);
  const { ticket } = await ensureMetaTicket({
    asset,
    identity,
    channel,
    referral: eventReferral as Record<string, unknown> | null,
    initialReferral: inheritedReferral,
  });

  const { message } = await persistMessage({
    asset,
    channel,
    identity,
    ticketId: ticket.id,
    direction: 'INBOUND',
    mid,
    event,
    occurredAt,
    referral: eventReferral,
    ...(fetchImpl ? { fetchImpl } : {}),
  });

  const identityUpdate: Prisma.ContactSocialIdentityUpdateInput = {};
  if (!identity.lastInboundAt || identity.lastInboundAt.getTime() < occurredAt.getTime()) identityUpdate.lastInboundAt = occurredAt;
  if (eventReferral) {
    identityUpdate.referral = eventReferral as unknown as Prisma.InputJsonValue;
    identityUpdate.referralAt = occurredAt;
  }
  if (Object.keys(identityUpdate).length > 0) await updateIdentity(identity, identityUpdate);
  await prisma.contact.update({
    where: { id: identity.contactId },
    data: { lastInteractionAt: occurredAt, lastActivityAt: occurredAt },
  });

  const fromAd = isAdReferral(eventReferral ?? inheritedReferral);
  await upsertLeadFromMetaInbound({
    tenantId: asset.tenantId,
    contactId: identity.contactId,
    ticketId: ticket.id,
    channel,
    fromAd,
    message,
  });
  return 'processed';
};

const ECHO_RECONCILE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Eco de mensagem enviada pela Página. Já gravada (nosso envio com message_id conciliado) → nada a fazer. Do nosso
 * app mas ainda sem o message_id gravado → tenta de novo depois. De outro app / do Meta Business Suite → OUTBOUND
 * sem despacho (sendMessage sem usuário e com externalId = caminho de eco do provedor).
 */
const handleEcho = async ({ asset, event, occurredAt, fetchImpl }: MetaMessagingInput): Promise<MetaMessagingResult> => {
  const channel = channelForAssetKind(asset.kind);
  const mid = str(event.message?.mid);
  const scopedId = str(event.recipient?.id);
  if (!mid || !scopedId) return 'ignored';

  const existing = await findMessageByExternalId(asset.tenantId, mid);
  if (existing) return 'processed';

  const appId = str(event.message?.app_id);
  const ours = Boolean(appId && getMetaConfig()?.appId === appId);
  const knownIdentity = await findSocialIdentity(channel, asset.externalId, scopedId);

  if (knownIdentity) {
    // Nosso envio ainda em andamento (PENDING): o message_id chega na resposta da Graph logo em seguida.
    const pending = await prisma.message.findFirst({
      where: {
        tenantId: asset.tenantId,
        contactId: knownIdentity.contactId,
        direction: 'OUTBOUND',
        status: 'PENDING',
        createdAt: { gte: new Date(Date.now() - ECHO_RECONCILE_WINDOW_MS) },
        ticket: { channel },
      },
      select: { id: true },
    });
    if (pending) throw new MetaRetryLaterError('Eco aguardando a confirmação do envio');
  }
  if (ours) return 'ignored';

  const { identity } = knownIdentity
    ? { identity: knownIdentity }
    : await ensureSocialIdentity({ asset, channel, scopedId, occurredAt, ...(fetchImpl ? { fetchImpl } : {}) });
  const { ticket } = await ensureMetaTicket({ asset, identity, channel, referral: null });
  await persistMessage({
    asset,
    channel,
    identity,
    ticketId: ticket.id,
    direction: 'OUTBOUND',
    mid,
    event,
    occurredAt,
    referral: null,
    extraMeta: { echo: true, source: 'META_INBOX', appId: appId ?? null },
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return 'processed';
};

const readMeta = (message: Message): Record<string, unknown> =>
  isRecord(message.metadata?.['meta']) ? { ...(message.metadata['meta'] as Record<string, unknown>) } : {};

const handleDeleted = async ({ asset, event, occurredAt }: MetaMessagingInput): Promise<MetaMessagingResult> => {
  const mid = str(event.message?.mid);
  if (!mid) return 'ignored';
  const existing = await findMessageByExternalId(asset.tenantId, mid);
  if (!existing) return 'ignored';
  const deletedAt = occurredAt.toISOString();
  const updated = await storageUpdateMessage(asset.tenantId, existing.id, {
    metadata: { deleted: true, deletedAt, meta: { ...readMeta(existing), deleted: true, deletedAt } },
  });
  if (updated) await emitMessageUpdatedEvents(asset.tenantId, existing.ticketId, updated);
  return 'processed';
};

const STATUS_BATCH = 100;

/** read/delivery: promove as nossas mensagens enviadas na conversa (nunca rebaixa READ para DELIVERED). */
const handleStatus = async (
  { asset, event, occurredAt }: MetaMessagingInput,
  target: 'READ' | 'DELIVERED'
): Promise<MetaMessagingResult> => {
  const channel = channelForAssetKind(asset.kind);
  const scopedId = str(event.sender?.id);
  if (!scopedId) return 'ignored';
  const identity = await findSocialIdentity(channel, asset.externalId, scopedId);
  if (!identity) return 'ignored';

  let watermark: number | null = null;
  const mids: string[] = [];
  if (target === 'READ') {
    watermark = normalizeMetaTimestamp(event.read?.watermark);
    const readMid = str(event.read?.mid);
    if (watermark === null && readMid) {
      // Instagram manda o mid da última mensagem lida, não um watermark.
      const readMessage = await findMessageByExternalId(asset.tenantId, readMid);
      watermark = readMessage ? readMessage.createdAt.getTime() : occurredAt.getTime();
    }
  } else {
    watermark = normalizeMetaTimestamp(event.delivery?.watermark);
    for (const value of event.delivery?.mids ?? []) {
      const mid = str(value);
      if (mid) mids.push(mid);
    }
  }
  if (watermark === null && mids.length === 0) return 'ignored';

  const candidates = await prisma.message.findMany({
    where: {
      tenantId: asset.tenantId,
      contactId: identity.contactId,
      direction: 'OUTBOUND',
      status: { in: target === 'READ' ? ['SENT', 'DELIVERED'] : ['SENT'] },
      ticket: { channel, metadata: { path: ['meta', 'assetExternalId'], equals: asset.externalId } },
      OR: [
        ...(mids.length > 0 ? [{ externalId: { in: mids } }] : []),
        ...(watermark !== null ? [{ createdAt: { lte: new Date(watermark) } }] : []),
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: STATUS_BATCH,
    select: { id: true, ticketId: true },
  });

  const at = new Date(watermark ?? occurredAt.getTime());
  for (const candidate of candidates) {
    const updated = await storageUpdateMessage(asset.tenantId, candidate.id, {
      status: target,
      ...(target === 'READ' ? { readAt: at } : { deliveredAt: at }),
    });
    if (updated) await emitMessageUpdatedEvents(asset.tenantId, candidate.ticketId, updated);
  }
  return candidates.length > 0 ? 'processed' : 'ignored';
};

const handleReaction = async ({ asset, event, occurredAt }: MetaMessagingInput): Promise<MetaMessagingResult> => {
  const reaction = event.reaction;
  const mid = str(reaction?.mid);
  const from = str(event.sender?.id);
  if (!reaction || !mid || !from) return 'ignored';
  const target = await findMessageByExternalId(asset.tenantId, mid);
  if (!target) return 'ignored';

  const meta = readMeta(target);
  const current = Array.isArray(meta['reactions']) ? (meta['reactions'] as unknown[]).filter(isRecord) : [];
  const others = current.filter((item) => item['from'] !== from);
  const reactions =
    reaction.action === 'unreact'
      ? others
      : [...others, { from, emoji: str(reaction.emoji), reaction: str(reaction.reaction), at: occurredAt.toISOString() }];
  const updated = await storageUpdateMessage(asset.tenantId, target.id, { metadata: { meta: { ...meta, reactions } } });
  if (updated) await emitMessageUpdatedEvents(asset.tenantId, target.ticketId, updated);
  return 'processed';
};

/** messaging_referrals: o cliente clicou num anúncio/link m.me com a conversa já aberta. */
const handleReferral = async ({ asset, event, occurredAt, fetchImpl }: MetaMessagingInput): Promise<MetaMessagingResult> => {
  const channel = channelForAssetKind(asset.kind);
  const scopedId = str(event.sender?.id);
  const referral = normalizeReferral(event.referral);
  if (!scopedId || !referral) return 'ignored';
  const { identity } = await ensureSocialIdentity({ asset, channel, scopedId, occurredAt, ...(fetchImpl ? { fetchImpl } : {}) });
  await updateIdentity(identity, { referral: referral as unknown as Prisma.InputJsonValue, referralAt: occurredAt });
  const open = await findOpenMetaTicket(asset.tenantId, identity.contactId, channel, asset.externalId);
  if (open) await setTicketReferral(asset, identity, channel, open, referral as unknown as Record<string, unknown>);
  return 'processed';
};

export const processMetaMessagingEvent = async (input: MetaMessagingInput): Promise<MetaMessagingResult> => {
  const { event } = input;
  if (event.message) {
    if (event.message.is_echo) return handleEcho(input);
    if (event.message.is_deleted) return handleDeleted(input);
    return handleInboundMessage(input);
  }
  if (event.postback) return handleInboundMessage(input);
  if (event.read) return handleStatus(input, 'READ');
  if (event.delivery) return handleStatus(input, 'DELIVERED');
  if (event.reaction) return handleReaction(input);
  if (event.referral) return handleReferral(input);
  return 'ignored';
};

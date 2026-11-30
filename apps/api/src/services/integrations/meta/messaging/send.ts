import type { ContactSocialIdentity, MetaAsset } from '@prisma/client';
import { updateMessage as storageUpdateMessage } from '@ticketz/storage';

import { getMetaConfig } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import type { Message, SendMessageDTO, Ticket } from '../../../../types/tickets';
import { HandledError } from '../../../../utils/http-validation';
import { assertOutboundMediaUrlAllowed } from '../../../whatsapp-media-url-policy';
import { getAssetAccessToken, markAssetIssue } from '../connection';
import { describeMetaIssue, MetaGraphError } from '../errors';
import { createMetaGraphClient, type GraphFetch } from '../graph-client';
import { channelLabel, readTicketMeta } from './ticket-meta';
import { computeMetaWindow, type MetaMessagingChannel, type MetaWindowView } from './window';

/**
 * Transporte de saída do Messenger e do Instagram Direct (docs/meta-channels.md § 6 "Envio"), chamado por
 * services/tickets/messaging/send-message.ts quando o ticket é MESSENGER/INSTAGRAM:
 *
 *   1. `prepareMetaSend` (antes de gravar a mensagem): ativo conectado, janela aberta (ou HUMAN_AGENT para resposta
 *      humana), limite de texto, tipo suportado e URL da mídia do nosso storage. Recusa → 409/400 sem linha FAILED.
 *   2. `dispatchMetaMessage` (depois de gravar): POST /{page-id}/messages com o token da Página (o Instagram vinculado
 *      à Página também responde por esse endpoint), grava o message_id da Meta como externalId e status SENT. Erro da
 *      Graph → mensagem FAILED com metadata.meta.error, ativo marcado quando o token/permissão caiu, 502 META_SEND_FAILED.
 *
 * Nada da política de outreach / instância do WhatsApp se aplica aqui.
 */

export const MESSENGER_TEXT_MAX_CHARS = 2000;
export const INSTAGRAM_TEXT_MAX_BYTES = 1000;

type AttachmentType = 'image' | 'video' | 'audio' | 'file';

type OutboundPart = { kind: 'attachment'; type: AttachmentType; url: string } | { kind: 'text'; text: string };

export type MetaSendContext = {
  asset: MetaAsset;
  identity: ContactSocialIdentity;
  channel: MetaMessagingChannel;
  pageId: string;
  scopedId: string;
  mode: 'RESPONSE' | 'HUMAN_AGENT';
  window: MetaWindowView;
  parts: OutboundPart[];
};

export type MetaSendDependencies = { fetchImpl?: GraphFetch; now?: Date };

const ATTACHMENT_BY_TYPE: Record<string, AttachmentType> = {
  IMAGE: 'image',
  VIDEO: 'video',
  AUDIO: 'audio',
  DOCUMENT: 'file',
};

export class MetaWindowClosedError extends HandledError {
  constructor(window: MetaWindowView) {
    super({
      status: 409,
      code: 'META_WINDOW_CLOSED',
      message: window.reason ?? 'A janela de resposta desta conversa fechou.',
      details: { window },
    });
  }
}

const badRequest = (code: string, message: string, details?: Record<string, unknown>) =>
  new HandledError({ status: 400, code, message, ...(details ? { details } : {}) });

const assertTextFits = (channel: MetaMessagingChannel, text: string) => {
  if (channel === 'INSTAGRAM') {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > INSTAGRAM_TEXT_MAX_BYTES) {
      throw badRequest(
        'META_TEXT_TOO_LONG',
        `A mensagem passou do limite do Instagram (${INSTAGRAM_TEXT_MAX_BYTES} bytes; acentos e emojis contam mais de um). Divida em mensagens menores.`,
        { limit: INSTAGRAM_TEXT_MAX_BYTES, unit: 'bytes', length: bytes }
      );
    }
    return;
  }
  const chars = Array.from(text).length;
  if (chars > MESSENGER_TEXT_MAX_CHARS) {
    throw badRequest(
      'META_TEXT_TOO_LONG',
      `A mensagem passou do limite do Messenger (${MESSENGER_TEXT_MAX_CHARS} caracteres). Divida em mensagens menores.`,
      { limit: MESSENGER_TEXT_MAX_CHARS, unit: 'characters', length: chars }
    );
  }
};

const buildParts = (channel: MetaMessagingChannel, input: SendMessageDTO): OutboundPart[] => {
  const type = (input.type ?? 'TEXT').toUpperCase();
  const text = (input.content ?? '').trim() || (input.caption ?? '').trim();

  if (type === 'TEXT') {
    if (!text) throw badRequest('META_EMPTY_MESSAGE', 'Escreva a mensagem antes de enviar.');
    assertTextFits(channel, text);
    return [{ kind: 'text', text }];
  }

  const attachmentType = ATTACHMENT_BY_TYPE[type];
  if (!attachmentType) {
    throw badRequest(
      'META_UNSUPPORTED_MESSAGE_TYPE',
      `O ${channelLabel(channel)} não aceita este tipo de mensagem pelo LeadEngine. Envie texto, imagem, vídeo, áudio ou arquivo.`,
      { type }
    );
  }
  const mediaUrl = (input.mediaUrl ?? '').trim();
  if (!mediaUrl) throw badRequest('META_MEDIA_REQUIRED', 'Anexe o arquivo antes de enviar.');
  // A Meta baixa a mídia pela URL: só aceitamos a do nosso storage (upload do Composer), como no WhatsApp.
  assertOutboundMediaUrlAllowed(mediaUrl);
  // Anexo não tem legenda na Meta: o texto vai numa segunda mensagem.
  const caption = (input.caption ?? '').trim() || (input.content ?? '').trim();
  if (caption) assertTextFits(channel, caption);
  return [{ kind: 'attachment', type: attachmentType, url: mediaUrl }, ...(caption ? [{ kind: 'text' as const, text: caption }] : [])];
};

/** Pré-checagem do envio. Lança HandledError (409 janela, 400 conteúdo, 409/503 ativo) sem gravar nada. */
export const prepareMetaSend = async ({
  tenantId,
  ticket,
  userId,
  input,
  now = new Date(),
}: {
  tenantId: string;
  ticket: Ticket;
  userId: string | null | undefined;
  input: SendMessageDTO;
  now?: Date;
}): Promise<MetaSendContext> => {
  const config = getMetaConfig();
  if (!config) {
    throw new HandledError({
      status: 503,
      code: 'META_NOT_CONFIGURED',
      message: 'A integração com a Meta não está configurada nesta instalação.',
    });
  }

  const meta = readTicketMeta(ticket.metadata);
  if (!meta || meta.channel !== ticket.channel) {
    throw new HandledError({
      status: 409,
      code: 'META_CONVERSATION_INVALID',
      message: 'Esta conversa não está ligada a uma Página ou conta do Instagram. Responda pelo canal em que o cliente escreveu.',
    });
  }

  const asset = await prisma.metaAsset.findFirst({ where: { id: meta.assetId, tenantId } });
  if (!asset || !asset.messagingEnabled) {
    throw new HandledError({
      status: 409,
      code: 'META_ASSET_DISCONNECTED',
      message: `A conta do ${channelLabel(meta.channel)} desta conversa não está mais conectada ao LeadEngine. Peça a um administrador para reconectar em Canais › Facebook e Instagram.`,
    });
  }

  const identity = await prisma.contactSocialIdentity.findUnique({
    where: {
      channel_assetExternalId_scopedId: {
        channel: meta.channel,
        assetExternalId: meta.assetExternalId,
        scopedId: meta.scopedId,
      },
    },
  });

  const window = computeMetaWindow({
    channel: meta.channel,
    lastInboundAt: identity?.lastInboundAt ?? null,
    referral: identity?.referral ?? null,
    referralAt: identity?.referralAt ?? null,
    humanAgentEnabled: config.humanAgentEnabled,
    now,
  });

  // HUMAN_AGENT é só para resposta digitada por uma pessoa: envio automático (sem usuário) fica bloqueado.
  const isHuman = typeof userId === 'string' && userId.trim().length > 0;
  if (!identity || !window.canSend || (window.state === 'HUMAN_AGENT' && !isHuman)) {
    throw new MetaWindowClosedError(
      window.state === 'HUMAN_AGENT'
        ? { ...window, canSend: false, reason: 'Fora da janela de 24 horas só dá para enviar respostas digitadas por um atendente.' }
        : window
    );
  }

  return {
    asset,
    identity,
    channel: meta.channel,
    pageId: asset.pageId,
    scopedId: meta.scopedId,
    mode: window.state === 'HUMAN_AGENT' ? 'HUMAN_AGENT' : 'RESPONSE',
    window,
    parts: buildParts(meta.channel, input),
  };
};

type GraphSendResponse = { recipient_id?: string; message_id?: string };

const buildGraphBody = (context: MetaSendContext, part: OutboundPart) => ({
  recipient: { id: context.scopedId },
  ...(context.mode === 'HUMAN_AGENT'
    ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' }
    : { messaging_type: 'RESPONSE' }),
  message:
    part.kind === 'text'
      ? { text: part.text }
      : { attachment: { type: part.type, payload: { url: part.url, is_reusable: false } } },
});

const readMetaMetadata = (message: Message): Record<string, unknown> => {
  const metadata = (message.metadata ?? {}) as Record<string, unknown>;
  const meta = metadata['meta'];
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...(meta as Record<string, unknown>) } : {};
};

/**
 * Envia pela Graph e atualiza a mensagem já gravada. Emite a atualização (SENT ou FAILED) por `emitUpdate`.
 * Em falha da primeira parte lança 502 META_SEND_FAILED com `{ issue }`; falha só da legenda deixa a mensagem SENT
 * com `metadata.meta.captionError`.
 */
export const dispatchMetaMessage = async ({
  tenantId,
  message,
  context,
  emitUpdate,
  dependencies = {},
}: {
  tenantId: string;
  message: Message;
  context: MetaSendContext;
  emitUpdate: (message: Message) => Promise<void>;
  dependencies?: MetaSendDependencies;
}): Promise<Message> => {
  const sentIds: string[] = [];
  let captionError: Record<string, unknown> | null = null;

  try {
    const config = getMetaConfig();
    if (!config) throw new MetaGraphError(0, { message: 'Meta não configurada', code: 2 }, 'send');
    const client = createMetaGraphClient({ config, ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}) });
    const accessToken = getAssetAccessToken(context.asset);

    for (const [index, part] of context.parts.entries()) {
      try {
        const response = await client.request<GraphSendResponse>(`${context.pageId}/messages`, {
          method: 'POST',
          accessToken,
          body: buildGraphBody(context, part),
          context: 'send',
          timeoutMs: 20_000,
        });
        if (response?.message_id) sentIds.push(response.message_id);
      } catch (error) {
        if (index === 0) throw error;
        captionError =
          error instanceof MetaGraphError
            ? { issue: describeMetaIssue(error.issue), technical: error.toTechnicalDetails() }
            : { message: error instanceof Error ? error.message : 'falha desconhecida' };
        logger.warn('integrations.meta.send.caption_failed', { tenantId, messageId: message.id, assetId: context.asset.id });
      }
    }
  } catch (error) {
    const graphError = error instanceof MetaGraphError ? error : null;
    const issueCode = graphError?.issue ?? 'UNKNOWN';
    const issue = describeMetaIssue(issueCode);
    const technical = graphError
      ? graphError.toTechnicalDetails()
      : { message: error instanceof Error ? error.message.slice(0, 300) : 'falha desconhecida' };

    logger.error('integrations.meta.send.failed', {
      tenantId,
      messageId: message.id,
      assetId: context.asset.id,
      channel: context.channel,
      issue: issueCode,
      category: graphError?.category ?? null,
      code: graphError?.code ?? null,
      subcode: graphError?.subcode ?? null,
    });

    const failed = await storageUpdateMessage(tenantId, message.id, {
      status: 'FAILED',
      metadata: {
        ...(message.metadata ?? {}),
        meta: {
          ...readMetaMetadata(message),
          channel: context.channel,
          assetId: context.asset.id,
          mode: context.mode,
          error: { issue, technical },
          failedAt: new Date().toISOString(),
        },
      },
    });
    const current = failed ?? message;
    if (failed) await emitUpdate(failed);

    if (graphError && (graphError.category === 'TOKEN_INVALID' || graphError.category === 'PERMISSION')) {
      await markAssetIssue(context.asset.id, graphError).catch((markError: unknown) => {
        logger.warn('integrations.meta.send.mark_issue_failed', {
          assetId: context.asset.id,
          error: markError instanceof Error ? markError.message : String(markError),
        });
      });
    }

    throw new HandledError({
      status: 502,
      code: 'META_SEND_FAILED',
      message: `${issue.title}. ${issue.action}`,
      details: { issue, messageId: current.id },
    });
  }

  const [providerMessageId, ...extraIds] = sentIds;
  const updated = await storageUpdateMessage(tenantId, message.id, {
    status: 'SENT',
    ...(providerMessageId ? { externalId: providerMessageId } : {}),
    metadata: {
      ...(message.metadata ?? {}),
      meta: {
        ...readMetaMetadata(message),
        channel: context.channel,
        assetId: context.asset.id,
        pageId: context.pageId,
        mode: context.mode,
        ...(context.mode === 'HUMAN_AGENT' ? { tag: 'HUMAN_AGENT' } : {}),
        providerMessageId: providerMessageId ?? null,
        ...(extraIds.length > 0 ? { captionMessageId: extraIds[0] } : {}),
        ...(captionError ? { captionError } : {}),
        sentAt: new Date().toISOString(),
      },
    },
  });

  const result = updated ?? message;
  if (updated) await emitUpdate(updated);
  logger.info('integrations.meta.send.sent', {
    tenantId,
    messageId: result.id,
    assetId: context.asset.id,
    channel: context.channel,
    mode: context.mode,
  });
  return result;
};

import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { enqueueInboundMediaJob } from '@ticketz/storage';

import { prisma } from '../../../../lib/prisma';
import { logger } from '../../../../config/logger';
import { addAllocations } from '../../../../data/lead-allocation-store';
import type { BrokerLeadRecord } from '../../../../config/lead-engine';
import { maskDocument, maskPhone } from '../../../../lib/pii';
import {
  inboundMessagesProcessedCounter,
  leadLastContactGauge,
  whatsappInboundMetrics,
  whatsappWebhookEventsCounter,
} from '../../../../lib/metrics';
import { createPerformanceTracker } from '../../../../lib/performance-tracker';
import { sendToFailedMessageDLQ } from '../../../../lib/failed-message-dlq';
import { sendMessage as sendMessageService } from '../../../../services/ticket-service';
import { saveWhatsAppMedia } from '../../../../services/whatsapp-media-service';
import { emitToCampaign, emitToTenant, emitToTicket } from '../../../../lib/socket-registry';
import { getAiRoutingPreferences } from '../../../../config/ai-route';
import {
  normalizeInboundMessage,
  type NormalizedInboundMessage,
  type NormalizedMessageType,
} from '../../utils/normalize';
import { DEFAULT_DEDUPE_TTL_MS } from '../constants';
import { registerDedupeKey, shouldSkipByDedupe } from '../dedupe';
import { mapErrorForLog } from '../logging';
import {
  pickPreferredName,
  readProvidedDocument,
  readString,
  resolveBrokerIdFromMetadata,
  resolveDeterministicContactIdentifier,
  resolveTenantIdentifiersFromMetadata,
  sanitizeDocument,
  sanitizePhone,
  uniqueStringList,
} from '../identifiers';
import {
  attemptAutoProvisionWhatsAppInstance,
  ensureInboundQueueForInboundMessage,
  getDefaultQueueId,
  isForeignKeyError,
  isUniqueViolation,
  isInboundAutoProvisionAllowed,
  provisionDefaultQueueForTenant,
  queueCacheByTenant,
  type WhatsAppInstanceRecord,
} from '../provisioning';
import { downloadViaBroker, downloadViaWhatsAppCdn } from '../media-downloader';
import {
  type InboundMessageDetails,
  type InboundWhatsAppEvent,
} from '../types';
import { isHttpUrl, MEDIA_MESSAGE_TYPES, toRecord } from './helpers';
import { extractMediaDownloadDetails } from './media-utils';
import { ensureContact } from './contact-service';
import { emitRealtimeUpdatesForInbound } from './realtime-service';
import { upsertLeadFromInbound } from './lead-service';
import { ensureTicketForContact } from './ticket-service';
import type { MessageType } from '../../../../types/tickets';
import { processAiAutoReply } from '../../../../services/ai-auto-reply-service';
import { handleInboundOptOut, type OptOutSendMessage } from '../../../../services/outreach/opt-out-service';
import { emitContactReplied } from '../../../../services/integrations/margens/feedback-emitters';

const resolveTimelineMessageType = (message: NormalizedInboundMessage): MessageType => {
  switch ((message as any).type) {
    case 'IMAGE':
    case 'VIDEO':
    case 'AUDIO':
    case 'DOCUMENT':
    case 'LOCATION':
    case 'CONTACT':
    case 'TEMPLATE':
      return (message as any).type as MessageType;
    case 'TEXT':
    default:
      return 'TEXT';
  }
};

export const processStandardInboundEvent = async (
  event: InboundWhatsAppEvent,
  now: number,
  { preloadedInstance }: { preloadedInstance?: WhatsAppInstanceRecord | null }
): Promise<boolean> => {
  const perfTracker = createPerformanceTracker({ operation: 'processStandardInboundEvent' });
  perfTracker.start('total');

  const {
    instanceId,
    contact,
    message,
    timestamp,
    direction,
    chatId,
    externalId,
    tenantId: eventTenantId,
    sessionId: eventSessionId,
  } = event;

  const instanceIdentifier =
    typeof instanceId === 'string' && instanceId.trim().length > 0 ? instanceId.trim() : null;
  let metricsInstanceId = instanceIdentifier ?? 'unknown';
  const normalizedPhone = sanitizePhone(contact.phone);
  const metadataRecord = toRecord(event.metadata);
  const metadataContact = toRecord(metadataRecord.contact);
  const deterministicIdentifiers = resolveDeterministicContactIdentifier({
    instanceId: instanceIdentifier,
    metadataRecord,
    metadataContact,
    sessionId:
      readString(eventSessionId) ?? readString(metadataRecord.sessionId) ?? readString((metadataRecord as any).session_id),
    externalId: externalId ?? null,
  });
  // `document` SEMPRE tem valor: sem documento no evento, cai num fallback derivado do telefone/ids. Serve para a
  // atribuição de campanha, as chaves de dedupe e o BrokerLead (que exige documento) — não é o documento do contato.
  const document = sanitizeDocument(contact.document, [
    normalizedPhone,
    deterministicIdentifiers.deterministicId,
    deterministicIdentifiers.contactId,
    deterministicIdentifiers.sessionId,
    instanceIdentifier,
  ]);
  // Documento que o evento de fato informou (ou null): só este pode ser gravado em Contact.document.
  const providedDocument = readProvidedDocument(contact.document);
  const requestId = readString((metadataRecord as any)['requestId']);
  const resolvedBrokerId = resolveBrokerIdFromMetadata(metadataRecord);
  const metadataTenantRecord = toRecord((metadataRecord as any).tenant);
  const metadataPushName = readString((metadataContact as any)['pushName']) ?? readString((metadataRecord as any)['pushName']);
  const resolvedAvatar = [
    (contact as any).avatarUrl,
    (metadataContact as any).avatarUrl,
    (metadataContact as any).profilePicUrl,
    (metadataContact as any).profilePicture,
  ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const resolvedName = pickPreferredName(metadataPushName, (contact as any).pushName, contact.name);

  const normalizedEventTenantId =
    typeof eventTenantId === 'string' && eventTenantId.trim().length > 0 ? eventTenantId.trim() : null;
  let metadataTenantId = readString((metadataRecord as any)['tenantId']);
  let metricsTenantId = normalizedEventTenantId ?? metadataTenantId ?? 'unknown';

  let perfEnded = false;
  const finalize = (result: boolean): boolean => {
    if (!perfEnded) {
      const totalDuration = perfTracker.end('total');

      whatsappInboundMetrics.observeLatency(
        {
          origin: 'webhook',
          tenantId: metricsTenantId ?? 'unknown',
          instanceId: metricsInstanceId ?? 'unknown',
        },
        totalDuration
      );

      if (totalDuration > 1000) {
        perfTracker.logSummary('info');
      }

      perfEnded = true;
    }
    return result;
  };

  if (normalizedEventTenantId) {
    if (!metadataTenantId || metadataTenantId !== normalizedEventTenantId) {
      (metadataRecord as any).tenantId = normalizedEventTenantId;
      metadataTenantId = normalizedEventTenantId;
    }
  } else if (eventTenantId && !metadataTenantId) {
    (metadataRecord as any).tenantId = eventTenantId;
    metadataTenantId = eventTenantId;
  }

  if (metadataTenantId) {
    let tenantRecordUpdated = false;
    const tenantRecordId = readString((metadataTenantRecord as any)['id']);
    if (!tenantRecordId || tenantRecordId !== metadataTenantId) {
      (metadataTenantRecord as any)['id'] = metadataTenantId;
      tenantRecordUpdated = true;
    }
    const tenantRecordTenantId = readString((metadataTenantRecord as any)['tenantId']);
    if (!tenantRecordTenantId || tenantRecordTenantId !== metadataTenantId) {
      (metadataTenantRecord as any)['tenantId'] = metadataTenantId;
      tenantRecordUpdated = true;
    }
    if (tenantRecordUpdated || (!metadataRecord.tenant && Object.keys(metadataTenantRecord).length > 0)) {
      (metadataRecord as any).tenant = metadataTenantRecord;
    }
  }

  const tenantIdForBrokerLookup = normalizedEventTenantId ?? metadataTenantId ?? null;

  (metadataRecord as any).direction = direction;
  if (chatId && !(metadataRecord as any).chatId) (metadataRecord as any).chatId = chatId;
  if (eventSessionId && !(metadataRecord as any).sessionId) (metadataRecord as any).sessionId = eventSessionId;

  const metadataBroker =
    (metadataRecord as any).broker && typeof (metadataRecord as any).broker === 'object'
      ? ((metadataRecord as any).broker as Record<string, unknown>)
      : null;
  if (metadataBroker) {
    (metadataBroker as any).direction = direction;
    (metadataBroker as any).instanceId = (metadataBroker as any).instanceId ?? instanceId;
    if (resolvedBrokerId && (!(metadataBroker as any).id || (metadataBroker as any).id !== resolvedBrokerId)) {
      (metadataBroker as any).id = resolvedBrokerId;
    }
  } else {
    (metadataRecord as any).broker = { direction, instanceId, ...(resolvedBrokerId ? { id: resolvedBrokerId } : {}) };
  }

  if (resolvedBrokerId && (!(metadataRecord as any).brokerId || (metadataRecord as any).brokerId !== resolvedBrokerId)) {
    (metadataRecord as any).brokerId = resolvedBrokerId;
  }

  const tenantIdentifiersForAutoProvision = resolveTenantIdentifiersFromMetadata(metadataRecord);

  let instance: WhatsAppInstanceRecord | null = preloadedInstance ?? null;
  let resolvedInstanceId = instanceIdentifier;

  const buildProvisionMetadata = (candidateId: string | null | undefined) => {
    const cloned = JSON.parse(JSON.stringify(metadataRecord ?? {})) as Record<string, unknown>;

    const ensureTenantHints = (target: Record<string, unknown>) => {
      if (!tenantIdForBrokerLookup) {
        return;
      }

      if (readString(target.tenantId) !== tenantIdForBrokerLookup) {
        target.tenantId = tenantIdForBrokerLookup;
      }

      const tenantRecord =
        (target.tenant && typeof target.tenant === 'object' && !Array.isArray(target.tenant)
          ? (target.tenant as Record<string, unknown>)
          : {}) ?? {};

      if (readString(tenantRecord.id) !== tenantIdForBrokerLookup) {
        tenantRecord.id = tenantIdForBrokerLookup;
      }
      if (readString(tenantRecord.tenantId) !== tenantIdForBrokerLookup) {
        tenantRecord.tenantId = tenantIdForBrokerLookup;
      }
      target.tenant = tenantRecord;
    };

    ensureTenantHints(cloned);

    if (!cloned.sessionId && eventSessionId) {
      cloned.sessionId = eventSessionId;
    }

    const brokerRecord =
      cloned.broker && typeof cloned.broker === 'object' && !Array.isArray(cloned.broker)
        ? (cloned.broker as Record<string, unknown>)
        : {};

    if (resolvedBrokerId) {
      if (readString(brokerRecord.id) !== resolvedBrokerId) {
        brokerRecord.id = resolvedBrokerId;
      }
      if (!brokerRecord.instanceId) {
        brokerRecord.instanceId = candidateId ?? resolvedBrokerId;
      }
    }

    ensureTenantHints(brokerRecord);

    if (candidateId && readString(cloned.instanceId) !== candidateId) {
      cloned.instanceId = candidateId;
    }

    cloned.broker = brokerRecord;

    return cloned;
  };

  const autoProvisionInstance = async (candidateId: string | null | undefined) => {
    if (!candidateId) {
      return null;
    }

    if (!isInboundAutoProvisionAllowed(tenantIdentifiersForAutoProvision)) {
      logger.warn('🎯 LeadEngine • WhatsApp :: 🚧 Autoprovisionamento ignorado para tenant não aprovado', {
        requestId,
        candidateId,
        tenantIdentifiers: tenantIdentifiersForAutoProvision,
        brokerId: resolvedBrokerId ?? null,
      });
      return null;
    }

    const provisionMetadata = buildProvisionMetadata(candidateId);

    try {
      const result = await attemptAutoProvisionWhatsAppInstance({
        instanceId: candidateId,
        metadata: provisionMetadata,
        requestId: requestId ?? null,
      });
      return result?.instance ?? null;
    } catch (error) {
      logger.error('🎯 LeadEngine • WhatsApp :: ⚠️ Falha ao autoprov instância durante ingestão', {
        error: mapErrorForLog(error),
        requestId,
        candidateId,
        brokerId: resolvedBrokerId ?? null,
        tenantId: tenantIdForBrokerLookup ?? null,
      });
      return null;
    }
  };

  // O tenant vem só do mapeamento instância → tenant (ou de uma dica explícita do contexto do webhook); não há
  // tenant padrão. `brokerId` é único apenas por tenant (@@unique([tenantId, brokerId])), então a busca por ele é
  // escopada pela dica de tenant e, sem dica, só aceita uma correspondência global única.
  const rejectUnresolvedInstance = (reason: 'unknown_instance' | 'tenant_mismatch' | 'ambiguous_broker_id') => {
    logger.warn('🎯 LeadEngine • WhatsApp :: ⚙️ Instância WhatsApp não localizada', {
      requestId,
      reason,
      tenantId: tenantIdForBrokerLookup,
      brokerId: resolvedBrokerId ?? null,
      instanceId: instanceIdentifier,
    });
    whatsappWebhookEventsCounter.inc({
      origin: 'webhook',
      tenantId: tenantIdForBrokerLookup ?? 'unknown',
      instanceId: instanceIdentifier ?? resolvedBrokerId ?? 'unknown',
      result: 'rejected',
      reason,
    });
    return finalize(false);
  };

  const matchesTenantHint = (candidate: WhatsAppInstanceRecord | null | undefined): boolean =>
    Boolean(candidate) && (!tenantIdForBrokerLookup || candidate?.tenantId === tenantIdForBrokerLookup);

  if (instance && !matchesTenantHint(instance)) {
    return rejectUnresolvedInstance('tenant_mismatch');
  }

  if (!instance && resolvedInstanceId) {
    const byId = await prisma.whatsAppInstance.findUnique({
      where: { id: resolvedInstanceId },
    });
    if (byId && !matchesTenantHint(byId)) {
      return rejectUnresolvedInstance('tenant_mismatch');
    }
    instance = byId ?? (await autoProvisionInstance(resolvedInstanceId));
  }

  if (!instance && resolvedBrokerId) {
    if (tenantIdForBrokerLookup) {
      instance = await prisma.whatsAppInstance.findFirst({
        where: { tenantId: tenantIdForBrokerLookup, brokerId: resolvedBrokerId },
      });
    } else {
      const candidates =
        (await prisma.whatsAppInstance.findMany({
          where: { brokerId: resolvedBrokerId },
          take: 2,
        })) ?? [];
      if (candidates.length > 1) {
        return rejectUnresolvedInstance('ambiguous_broker_id');
      }
      instance = candidates[0] ?? null;
    }
    instance = instance ?? (await autoProvisionInstance(resolvedBrokerId));
  }

  // Sem identificador de instância, mas com tenant explícito (ex.: reprocessamento de enquete), escolhemos a
  // instância do próprio tenant de forma determinística. Um identificador desconhecido nunca cai aqui: é rejeitado.
  if (!instance && !instanceIdentifier && !resolvedBrokerId && tenantIdForBrokerLookup) {
    const tenantInstances =
      (await prisma.whatsAppInstance.findMany({
        where: { tenantId: tenantIdForBrokerLookup },
      })) ?? [];

    const isActiveInstance = (candidate: WhatsAppInstanceRecord): boolean =>
      Boolean(candidate?.connected && candidate?.status === 'connected');

    const scoredInstances = tenantInstances
      .map((candidate) => {
        const lastSeenAt = candidate?.lastSeenAt ? new Date(candidate.lastSeenAt).getTime() : 0;
        const updatedAt = candidate?.updatedAt ? new Date(candidate.updatedAt).getTime() : 0;
        const createdAt = candidate?.createdAt ? new Date(candidate.createdAt).getTime() : 0;

        return {
          candidate,
          score: {
            active: isActiveInstance(candidate),
            lastSeenAt,
            updatedAt,
            createdAt,
          },
        };
      })
      .sort((left, right) => {
        if (left.score.active !== right.score.active) {
          return left.score.active ? -1 : 1;
        }

        if (left.score.updatedAt !== right.score.updatedAt) {
          return right.score.updatedAt - left.score.updatedAt;
        }

        if (left.score.lastSeenAt !== right.score.lastSeenAt) {
          return right.score.lastSeenAt - left.score.lastSeenAt;
        }

        if (left.score.createdAt !== right.score.createdAt) {
          return right.score.createdAt - left.score.createdAt;
        }

        return (left.candidate?.id ?? '').localeCompare(right.candidate?.id ?? '');
      });

    const activeCandidates = scoredInstances.filter(({ candidate }) => candidate && isActiveInstance(candidate));

    if (activeCandidates.length > 1) {
      logger.error('🎯 LeadEngine • WhatsApp :: ⚠️ Múltiplas instâncias ativas para o tenant', {
        requestId,
        tenantId: tenantIdForBrokerLookup,
        instanceIds: activeCandidates.map(({ candidate }) => candidate?.id).filter(Boolean),
      });
    }

    instance = scoredInstances[0]?.candidate ?? null;
  }

  if (!instance) {
    return rejectUnresolvedInstance('unknown_instance');
  }

  if (!matchesTenantHint(instance)) {
    return rejectUnresolvedInstance('tenant_mismatch');
  }

  if (!resolvedInstanceId) {
    resolvedInstanceId = instance.id;
  }

  metricsInstanceId = resolvedInstanceId ?? metricsInstanceId;
  metricsTenantId = instance.tenantId ?? metricsTenantId;

  const tenantId = instance.tenantId;

  const campaigns = await prisma.campaign.findMany({
    where: {
      tenantId,
      whatsappInstanceId: instance.id,
      status: 'active',
      allocations: { some: { tenantId, lead: { tenantId, ...(document ? { document } : { phone: normalizedPhone ?? undefined }) } } },
    },
    select: { id: true, name: true, status: true, whatsappInstanceId: true, tenantId: true, agreementId: true },
    take: 2,
  });
  // Only an unambiguous existing allocation establishes a campaign origin.
  if (campaigns.length !== 1 || (!document && !normalizedPhone)) campaigns.length = 0;

  const leadName = resolvedName ?? normalizedPhone ?? 'Contato WhatsApp';
  const registrations = uniqueStringList((contact as any).registrations || null);
  const leadIdBase = (message as any).id || `${instance.id}:${normalizedPhone ?? document}:${timestamp ?? now}`;

  const queueResolution = await ensureInboundQueueForInboundMessage({
    tenantId,
    requestId: requestId ?? null,
    instanceId: instance.id ?? null,
  });

  if (!queueResolution.queueId) {
    if (queueResolution.error) {
      logger.warn('🎯 LeadEngine • WhatsApp :: 🧱 Mensagem estacionada por ausência de fila padrão', {
        requestId,
        tenantId,
        instanceId: instance.id,
        reason: queueResolution.error.reason,
        recoverable: queueResolution.error.recoverable,
      });
    }
    return finalize(false);
  }

  const queueId = queueResolution.queueId;

  const contactRecord = await ensureContact(tenantId, {
    phone: normalizedPhone,
    name: leadName,
    document: providedDocument,
    // Sem documento no evento, o fallback só ajuda a reencontrar o contato; nunca substitui um documento gravado.
    fallbackDocument: providedDocument ? null : document,
    registrations,
    timestamp,
    avatar: resolvedAvatar ?? null,
  });

  const contactName =
    contactRecord.displayName ??
    contactRecord.fullName ??
    leadName ??
    resolvedName ??
    null;

  const primaryPhone = contactRecord.primaryPhone ?? normalizedPhone ?? null;
  const remoteJid =
    (typeof chatId === 'string' && chatId.trim().length > 0 ? chatId.trim() : null) ??
    deterministicIdentifiers.contactId ??
    normalizedPhone ??
    null;

  const ticketMetadata: Record<string, unknown> = {
    source: 'WHATSAPP',
    instanceId,
    campaignIds: campaigns.map((campaign) => campaign.id),
    pipelineStep: 'follow-up',
  };

  if (contactName) {
    ticketMetadata.contactName = contactName;
  }
  if (primaryPhone) {
    ticketMetadata.contactPhone = primaryPhone;
  }

  ticketMetadata.contact = {
    id: contactRecord.id,
    name: contactName ?? 'Contato WhatsApp',
    phone: primaryPhone ?? null,
    pushName: resolvedName ?? null,
    remoteJid,
  };

  ticketMetadata.whatsapp = {
    pushName: resolvedName ?? null,
    phone: primaryPhone ?? normalizedPhone ?? null,
    remoteJid,
    instanceId,
  };

  const ticketSubject =
    contactRecord.displayName || contactRecord.fullName || contactRecord.primaryPhone || 'Contato WhatsApp';

  const ticketId = await ensureTicketForContact(tenantId, contactRecord.id, queueId, ticketSubject, ticketMetadata);
  if (!ticketId) {
    logger.error('🎯 LeadEngine • WhatsApp :: 🚧 Não consegui garantir o ticket para a mensagem inbound', {
      requestId,
      tenantId,
      instanceId: instance.id,
      messageId: (message as any).id ?? null,
    });
    return finalize(false);
  }

  const normalizedMessage = normalizeInboundMessage(message as InboundMessageDetails);
  const messageKeyRecord =
    message && typeof message === 'object' && 'key' in message && (message as any).key && typeof (message as any).key === 'object'
      ? ((message as any).key as { id?: string | null })
      : null;

  const messageExternalId =
    readString(externalId) ??
    readString((normalizedMessage as any).id) ??
    readString((message as InboundMessageDetails).id) ??
    readString(messageKeyRecord?.id) ??
    (event as any).id ??
    randomUUID();

  if (messageExternalId && !(metadataRecord as any).externalId) {
    (metadataRecord as any).externalId = messageExternalId;
  }

  const metadataBrokerRecord =
    (metadataRecord as any).broker && typeof (metadataRecord as any).broker === 'object'
      ? ((metadataRecord as any).broker as Record<string, unknown>)
      : null;
  if (metadataBrokerRecord) {
    if (messageExternalId && !(metadataBrokerRecord as any).messageId) {
      (metadataBrokerRecord as any).messageId = messageExternalId;
    }
    (metadataBrokerRecord as any).direction = direction;
    (metadataBrokerRecord as any).instanceId = (metadataBrokerRecord as any).instanceId ?? instanceId;
  } else if (messageExternalId) {
    (metadataRecord as any).broker = { direction, instanceId, messageId: messageExternalId };
  }

  const brokerTimestamp = (normalizedMessage as any).brokerMessageTimestamp;
  const normalizedTimestamp = (() => {
    if (typeof brokerTimestamp === 'number') {
      return brokerTimestamp > 1_000_000_000_000 ? brokerTimestamp : brokerTimestamp * 1000;
    }
    if (timestamp) {
      const parsed = Date.parse(timestamp as any);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
  })();

  const dedupeKeyMessage = `${tenantId}:${resolvedInstanceId}:${messageExternalId ?? (normalizedMessage as any).id}`;
  if (direction === 'INBOUND' && (await shouldSkipByDedupe(dedupeKeyMessage, now))) {
    logger.info('🎯 LeadEngine • WhatsApp :: ♻️ Mensagem ignorada (janela de dedupe em ação)', {
      requestId,
      tenantId,
      ticketId,
      brokerMessageId: (normalizedMessage as any).id,
      dedupeKey: dedupeKeyMessage,
    });
    return finalize(true);
  }

  let downloadedMediaSuccessfully = false;
  let signedMediaUrlExpiresIn: number | null = null;
  let pendingMediaJobDetails:
    | {
        directPath: string | null;
        mediaKey: string | null;
        mediaType: NormalizedMessageType | null;
        fileName: string | null;
        mimeType: string | null;
        size: number | null;
      }
    | null = null;

  const shouldAttemptMediaDownload =
    MEDIA_MESSAGE_TYPES.has((normalizedMessage as any).type) &&
    !isHttpUrl((normalizedMessage as any).mediaUrl ?? undefined);

  if (shouldAttemptMediaDownload) {
    const mediaDetails = extractMediaDownloadDetails(normalizedMessage, metadataRecord);
    const hasDownloadMetadata = Boolean(mediaDetails.directPath || mediaDetails.mediaKey);

    let downloadResult:
      | Awaited<ReturnType<typeof downloadViaWhatsAppCdn>>
      | Awaited<ReturnType<typeof downloadViaBroker>>
      | null = null;

    try {
      downloadResult = await Promise.race([
        downloadViaWhatsAppCdn(mediaDetails.raw, mediaDetails.rawKey ?? undefined),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);

      if (!downloadResult) {
        logger.debug('🎯 LeadEngine • WhatsApp :: ⏱️ Download de mídia pelo CDN do WhatsApp excedeu o tempo - será processado em background', {
          requestId,
          tenantId,
          instanceId,
          messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
        });
      }
    } catch (error) {
      logger.warn('🎯 LeadEngine • WhatsApp :: ⚠️ Falha ao baixar mídia inbound diretamente do CDN do WhatsApp', {
        error: mapErrorForLog(error),
        requestId,
        tenantId,
        instanceId,
        brokerId: resolvedBrokerId ?? null,
        messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
        mediaType: (normalizedMessage as any).type,
      });
    }

    if (!downloadResult) {
      if (!hasDownloadMetadata) {
        logger.warn('🎯 LeadEngine • WhatsApp :: ⚠️ Metadados insuficientes para download de mídia inbound', {
          requestId,
          tenantId,
          instanceId,
          brokerId: resolvedBrokerId ?? null,
          messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
          mediaType: (normalizedMessage as any).type,
        });
      } else {
        logger.info('🎯 LeadEngine • WhatsApp :: ⬇️ Baixando mídia inbound a partir do broker', {
          requestId,
          tenantId,
          instanceId,
          brokerId: resolvedBrokerId ?? null,
          messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
          mediaType: (normalizedMessage as any).type,
          hasDirectPath: Boolean(mediaDetails.directPath),
          hasMediaKey: Boolean(mediaDetails.mediaKey),
        });

        try {
          downloadResult = await Promise.race([
            downloadViaBroker({
              brokerId: resolvedBrokerId ?? null,
              instanceId: resolvedInstanceId,
              tenantId,
              mediaKey: mediaDetails.mediaKey,
              directPath: mediaDetails.directPath,
              messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
              mediaType: (normalizedMessage as any).type,
            }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
          ]);

          if (!downloadResult) {
            logger.debug('🎯 LeadEngine • WhatsApp :: ⏱️ Download de mídia via broker timeout - será processado em background', {
              requestId,
              tenantId,
              instanceId,
              messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
            });
          }
        } catch (error) {
          logger.error('🎯 LeadEngine • WhatsApp :: ❌ Falha ao baixar mídia inbound via broker', {
            error: mapErrorForLog(error),
            requestId,
            tenantId,
            instanceId,
            brokerId: resolvedBrokerId ?? null,
            messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
            mediaType: (normalizedMessage as any).type,
          });
        }
      }

      if (!downloadedMediaSuccessfully && hasDownloadMetadata) {
        pendingMediaJobDetails = {
          directPath: mediaDetails.directPath,
          mediaKey: mediaDetails.mediaKey,
          mediaType: (normalizedMessage as any).type,
          fileName: mediaDetails.fileName,
          mimeType: mediaDetails.mimeType,
          size: mediaDetails.size,
        };
        (metadataRecord as any)['media_pending'] = true;
      }
    }

    if (downloadResult && downloadResult.buffer.length > 0) {
      const saveInput: Parameters<typeof saveWhatsAppMedia>[0] = {
        buffer: downloadResult.buffer,
        tenantId,
        instanceId: instanceIdentifier as string,
        chatId,
        messageId: externalId ?? (normalizedMessage as any).id ?? null,
      };

      if (mediaDetails.fileName) saveInput.originalName = mediaDetails.fileName;

      const mimeCandidate =
        (normalizedMessage as any).mimetype ??
        mediaDetails.mimeType ??
        downloadResult.mimeType ??
        null;

      if (mimeCandidate) saveInput.mimeType = mimeCandidate;

      const descriptor = await saveWhatsAppMedia(saveInput);
      signedMediaUrlExpiresIn = descriptor.expiresInSeconds;

      const resolvedMimeType =
        (normalizedMessage as any).mimetype ??
        mediaDetails.mimeType ??
        downloadResult.mimeType ??
        saveInput.mimeType ??
        null;
      if (!(normalizedMessage as any).mimetype && resolvedMimeType) {
        (normalizedMessage as any).mimetype = resolvedMimeType;
      }

      const resolvedSize =
        (normalizedMessage as any).fileSize ??
        mediaDetails.size ??
        downloadResult.size ??
        downloadResult.buffer.length;
      if (!(normalizedMessage as any).fileSize && resolvedSize !== null) {
        (normalizedMessage as any).fileSize = resolvedSize;
      }

      const resolvedFileName =
        mediaDetails.fileName ?? downloadResult.fileName ?? saveInput.originalName ?? null;

      (normalizedMessage as any).mediaUrl = descriptor.mediaUrl;
      downloadedMediaSuccessfully = true;

      const metadataMedia = toRecord((metadataRecord as any).media);
      (metadataMedia as any).url = descriptor.mediaUrl;
      (metadataMedia as any).urlExpiresInSeconds = descriptor.expiresInSeconds;
      if ((normalizedMessage as any).caption) (metadataMedia as any).caption = (normalizedMessage as any).caption;
      if ((normalizedMessage as any).mimetype) (metadataMedia as any).mimetype = (normalizedMessage as any).mimetype;
      if ((normalizedMessage as any).fileSize !== null && (normalizedMessage as any).fileSize !== undefined) {
        (metadataMedia as any).size = (normalizedMessage as any).fileSize;
      }
      if (resolvedFileName) (metadataMedia as any).fileName = resolvedFileName;

      (metadataRecord as any).media = metadataMedia;
      if ('media_pending' in metadataRecord) delete (metadataRecord as Record<string, unknown>).media_pending;
      pendingMediaJobDetails = null;

      logger.info('🎯 LeadEngine • WhatsApp :: ✅ Mídia inbound baixada e armazenada localmente', {
        requestId,
        tenantId,
        instanceId,
        brokerId: resolvedBrokerId ?? null,
        messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
        mediaType: (normalizedMessage as any).type,
        mediaUrl: descriptor.mediaUrl,
        fileName: resolvedFileName,
        size: (normalizedMessage as any).fileSize ?? null,
      });
    } else if (downloadResult) {
      logger.warn('🎯 LeadEngine • WhatsApp :: ⚠️ Download de mídia inbound retornou payload vazio', {
        requestId,
        tenantId,
        instanceId,
        brokerId: resolvedBrokerId ?? null,
        messageId: messageExternalId ?? (normalizedMessage as any).id ?? null,
        mediaType: (normalizedMessage as any).type,
      });
    }
  }

  const currentMediaUrl = (normalizedMessage as any).mediaUrl ?? null;
  if (!downloadedMediaSuccessfully && currentMediaUrl && !isHttpUrl(currentMediaUrl)) {
    (normalizedMessage as any).mediaUrl = null;
    const metadataMedia = (metadataRecord as any).media;
    if (metadataMedia && typeof metadataMedia === 'object' && !Array.isArray(metadataMedia)) {
      delete (metadataMedia as Record<string, unknown>)['url'];
      if (Object.keys(metadataMedia as Record<string, unknown>).length === 0) {
        delete (metadataRecord as any).media;
      }
    }
  }

  let persistedMessage: Awaited<ReturnType<typeof sendMessageService>> | null = null;

  const timelineMessageType = resolveTimelineMessageType(normalizedMessage);

  try {
    const resolvedMediaUrl =
      downloadedMediaSuccessfully || isHttpUrl((normalizedMessage as any).mediaUrl ?? undefined)
        ? (normalizedMessage as any).mediaUrl
        : null;

    const messageMetadata: Record<string, unknown> = {
      broker: {
        messageId: messageExternalId ?? (normalizedMessage as any).id,
        clientMessageId: (normalizedMessage as any).clientMessageId,
        conversationId: (normalizedMessage as any).conversationId,
        instanceId,
        campaignIds: campaigns.map((campaign) => campaign.id),
      },
      externalId: messageExternalId ?? undefined,
      media: resolvedMediaUrl
        ? {
            url: resolvedMediaUrl,
            mimetype: (normalizedMessage as any).mimetype,
            caption: (normalizedMessage as any).caption,
            size: (normalizedMessage as any).fileSize,
            urlExpiresInSeconds: signedMediaUrlExpiresIn ?? undefined,
          }
        : undefined,
      location:
        (normalizedMessage as any).latitude || (normalizedMessage as any).longitude
          ? {
              latitude: (normalizedMessage as any).latitude,
              longitude: (normalizedMessage as any).longitude,
              name: (normalizedMessage as any).locationName,
            }
          : undefined,
      contacts: (normalizedMessage as any).contacts ?? undefined,
      raw: (normalizedMessage as any).raw,
      eventMetadata: event.metadata ?? {},
      receivedAt: (normalizedMessage as any).receivedAt,
      brokerMessageTimestamp: (normalizedMessage as any).brokerMessageTimestamp,
      normalizedTimestamp,
    };

    if (pendingMediaJobDetails) (messageMetadata as any).media_pending = true;

    persistedMessage = await sendMessageService(tenantId, undefined, {
      ticketId,
      content: (normalizedMessage as any).text ?? '[Mensagem]',
      type: timelineMessageType,
      direction,
      externalId: messageExternalId ?? undefined,
      mediaUrl: resolvedMediaUrl ?? undefined,
      metadata: messageMetadata,
    });
  } catch (error) {
    logger.error('🎯 LeadEngine • WhatsApp :: 💾 Falha ao salvar a mensagem inbound na timeline do ticket', {
      error: mapErrorForLog(error),
      requestId,
      tenantId,
      ticketId,
      messageId: (message as any).id ?? null,
    });

    sendToFailedMessageDLQ(
      messageExternalId ?? (normalizedMessage as any).id ?? 'unknown',
      tenantId,
      error,
      {
        instanceId: resolvedInstanceId,
        failureCount: 1,
        payload: normalizedMessage,
        metadata: { requestId, ticketId, reason: 'message_persistence_failed' },
      }
    );
  }

  // Retorno para o Margens: a pessoa respondeu (só contato com vínculo de lá; no máximo um evento por contato a cada
  // 24 h). Não lança: falha ao gravar o evento não interrompe o inbound.
  if (persistedMessage && direction === 'INBOUND') {
    await emitContactReplied({ tenantId, contactId: contactRecord.id, messageId: persistedMessage.id });
  }

  // Opt-out ("SAIR", "pare", "não quero"…): supressão + UMA confirmação, ANTES da IA (que é pulada) e ANTES de
  // registrar a chave de dedupe. Se gravar a supressão falhar, o erro sobe: o job da fila inbound
  // (inbound-queue.ts) é reprocessado com backoff (até 5 tentativas) — a mensagem já gravada é reaproveitada
  // pelo externalId único, a chave de dedupe ainda não existe, então o opt-out roda de novo. A confirmação só sai
  // quando a supressão é criada (e tem idempotencyKey própria), logo nunca duplica.
  let optOutMatched = false;
  if (persistedMessage && direction === 'INBOUND' && persistedMessage.content) {
    try {
      const optOut = await handleInboundOptOut({
        tenantId,
        ticketId,
        contactId: contactRecord.id,
        instanceId: resolvedInstanceId ?? null,
        phone: (contactRecord as { primaryPhone?: string | null }).primaryPhone ?? normalizedPhone ?? null,
        messageId: persistedMessage.id,
        text: persistedMessage.content,
        sendMessage: sendMessageService as unknown as OptOutSendMessage,
      });
      optOutMatched = optOut.matched;
      if (optOut.matched) {
        logger.info('🎯 LeadEngine • WhatsApp :: 🚫 Opt-out recebido', {
          requestId,
          tenantId,
          ticketId,
          contactId: contactRecord.id,
          messageId: persistedMessage.id,
          keyword: optOut.keyword,
          suppressionCreated: optOut.suppressionCreated,
          confirmationSent: optOut.confirmationSent,
        });
      }
    } catch (error) {
      logger.error('🎯 LeadEngine • WhatsApp :: 🚨 Falha ao gravar opt-out — o evento será reprocessado', {
        error: mapErrorForLog(error),
        requestId,
        tenantId,
        ticketId,
        messageId: persistedMessage.id,
      });
      throw error;
    }
  }

  if (persistedMessage) {
    await registerDedupeKey(dedupeKeyMessage, now, DEFAULT_DEDUPE_TTL_MS);

    const providerMessageId = (normalizedMessage as any).id ?? null;

    if (pendingMediaJobDetails) {
      try {
        await enqueueInboundMediaJob({
          tenantId,
          messageId: persistedMessage.id,
          messageExternalId: messageExternalId ?? providerMessageId,
          instanceId: resolvedInstanceId,
          brokerId: resolvedBrokerId ?? null,
          mediaType: pendingMediaJobDetails.mediaType ?? null,
          mediaKey: pendingMediaJobDetails.mediaKey,
          directPath: pendingMediaJobDetails.directPath,
          metadata: {
            requestId: requestId ?? null,
            eventId: (event as any).id ?? null,
            fileName: pendingMediaJobDetails.fileName,
            mimeType: pendingMediaJobDetails.mimeType,
            size: pendingMediaJobDetails.size,
          },
        });
      } catch (error) {
        logger.error('🎯 LeadEngine • WhatsApp :: ⚠️ Falha ao enfileirar job de mídia inbound', {
          error: mapErrorForLog(error),
          tenantId,
          ticketId,
          instanceId,
          messageId: persistedMessage.id,
        });
      }
    }

    const safeInstanceId = resolvedInstanceId ?? instanceId ?? 'unknown';

    await emitRealtimeUpdatesForInbound({
      tenantId,
      ticketId,
      instanceId: safeInstanceId,
      message: persistedMessage,
      providerMessageId,
      emitTicketRealtimeEvents: false,
    });

    let inboundLeadId: string | null = null;

    if (direction === 'INBOUND') {
      try {
        const { lead } = await upsertLeadFromInbound({
          tenantId,
          contactId: contactRecord.id,
          ticketId,
          instanceId: safeInstanceId,
          providerMessageId,
          message: persistedMessage,
        });
        inboundLeadId = lead.id;
      } catch (error) {
        logger.error('🎯 LeadEngine • WhatsApp :: ⚠️ Falha ao sincronizar lead inbound', {
          error: mapErrorForLog(error),
          requestId,
          tenantId,
          ticketId,
          instanceId,
          contactId: contactRecord.id,
          messageId: persistedMessage.id,
          providerMessageId,
        });
      }
    }

    inboundMessagesProcessedCounter.inc({
      origin: 'legacy',
      tenantId,
      instanceId: safeInstanceId,
    });

    logger.info('🎯 LeadEngine • WhatsApp :: ✅ Mensagem inbound processada', {
      requestId,
      tenantId,
      ticketId,
      contactId: contactRecord.id,
      instanceId: safeInstanceId,
      messageId: persistedMessage.id,
      providerMessageId,
      leadId: inboundLeadId,
    });

    // Processar resposta automática da IA se configurado
    const messageMetadata =
      persistedMessage &&
      typeof persistedMessage.metadata === 'object' &&
      persistedMessage.metadata !== null &&
      !Array.isArray(persistedMessage.metadata)
        ? (persistedMessage.metadata as Record<string, unknown>)
        : null;
    const metadataFlags =
      messageMetadata &&
      typeof messageMetadata.flags === 'object' &&
      messageMetadata.flags !== null &&
      !Array.isArray(messageMetadata.flags)
        ? (messageMetadata.flags as Record<string, unknown>)
        : null;
    const skipServerAiFlag = metadataFlags?.skipServerAi === true;

    if (direction === 'INBOUND' && persistedMessage.content) {
      if (optOutMatched) {
        logger.info('🤖 AI AUTO-REPLY :: ⏭️ PULADO - mensagem de opt-out', {
          tenantId,
          ticketId,
          messageId: persistedMessage.id,
        });
      } else if (skipServerAiFlag) {
        logger.info('🤖 AI AUTO-REPLY :: ⏭️ PULADO - sinalizado via metadata.flags.skipServerAi', {
          tenantId,
          ticketId,
          messageId: persistedMessage.id,
        });
      } else {
        const { serverAutoReplyEnabled } = getAiRoutingPreferences();
        if (!serverAutoReplyEnabled) {
          logger.debug('AI AUTO-REPLY :: skipped before call (server auto-reply disabled)', {
            tenantId,
            ticketId,
            messageId: persistedMessage.id,
          });
          // não chama o serviço para evitar custo/ruído quando flag está off
        } else {
          let aiPromise;
          try {
            aiPromise = processAiAutoReply({
              tenantId,
              ticketId,
              messageId: persistedMessage.id,
              messageContent: persistedMessage.content,
              contactId: contactRecord.id,
              queueId: queueId ?? null,
            });
          } catch (syncError) {
            logger.error('LeadEngine WhatsApp :: ERRO SINCRONO ao chamar AI auto-reply', {
              error: syncError instanceof Error
                ? {
                    name: syncError.name,
                    message: syncError.message,
                    stack: syncError.stack,
                  }
                : String(syncError),
              tenantId,
              ticketId,
            });
            // Não continuar se houve erro síncrono
            return finalize(false);
          }

          aiPromise.catch((error) => {
            logger.error('🎯 LeadEngine • WhatsApp :: ⚠️ Falha ao processar resposta automática da IA', {
              error: mapErrorForLog(error),
              requestId,
              tenantId,
              ticketId,
              messageId: persistedMessage.id,
            });
          });
        }
      }
    }
  }

  const allocationTargets = campaigns.map((campaign) => ({ campaign, target: { campaignId: campaign.id } }));

  for (const { campaign, target } of allocationTargets) {
    const campaignId = campaign?.id ?? null;
    const agreementId = campaign?.agreementId || 'unknown';
    const allocationDedupeKey = campaignId
      ? `${tenantId}:${campaignId}:${document || normalizedPhone || leadIdBase}`
      : `${tenantId}:${resolvedInstanceId}:${document || normalizedPhone || leadIdBase}`;

    if (campaignId && (await shouldSkipByDedupe(allocationDedupeKey, now))) {
      logger.info('🎯 LeadEngine • WhatsApp :: ⏱️ Mensagem já tratada nas últimas 24h — evitando duplicidade', {
        requestId,
        tenantId,
        campaignId,
        instanceId: resolvedInstanceId,
        messageId: (message as any).id ?? null,
        phone: maskPhone(normalizedPhone ?? null),
        dedupeKey: allocationDedupeKey,
      });
      continue;
    }

    const brokerLead: BrokerLeadRecord & { raw: Record<string, unknown> } = {
      id: campaignId ? `${leadIdBase}:${campaignId}` : `${leadIdBase}:instance:${resolvedInstanceId}`,
      fullName: leadName,
      document,
      registrations,
      agreementId,
      tags: ['inbound-whatsapp'],
      raw: {
        from: contact,
        message,
        metadata: event.metadata ?? {},
        receivedAt: timestamp ?? new Date(now).toISOString(),
      },
    };
    if (normalizedPhone) brokerLead.phone = normalizedPhone;

    try {
      const { newlyAllocated, summary } = await addAllocations(tenantId, target, [brokerLead]);
      await registerDedupeKey(allocationDedupeKey, now, DEFAULT_DEDUPE_TTL_MS);

      if (newlyAllocated.length > 0) {
        const allocation = newlyAllocated[0]!;
        logger.info('🎯 LeadEngine • WhatsApp :: 🎯 Lead inbound alocado com sucesso', {
          tenantId,
          campaignId: allocation.campaignId ?? campaignId,
          instanceId,
          allocationId: allocation.allocationId,
          phone: maskPhone(normalizedPhone ?? null),
          leadId: allocation.leadId,
        });

        const realtimePayload = {
          tenantId,
          campaignId: allocation.campaignId ?? null,
          agreementId: allocation.agreementId ?? null,
          instanceId: allocation.instanceId,
          allocation,
          summary,
        };

        emitToTenant(tenantId, 'leadAllocations.new', realtimePayload);
        if (allocation.campaignId) {
          emitToCampaign(allocation.campaignId, 'leadAllocations.new', realtimePayload);
        }
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        logger.debug('🎯 LeadEngine • WhatsApp :: ⛔ Lead inbound já alocado recentemente — ignorando duplicidade', {
          tenantId,
          campaignId: campaignId ?? undefined,
          instanceId: resolvedInstanceId,
          phone: maskPhone(normalizedPhone ?? null),
        });
        await registerDedupeKey(allocationDedupeKey, now, DEFAULT_DEDUPE_TTL_MS);
        continue;
      }

      logger.error('🎯 LeadEngine • WhatsApp :: 🚨 Falha ao alocar lead inbound', {
        error: mapErrorForLog(error),
        tenantId,
        campaignId: campaignId ?? undefined,
        instanceId: resolvedInstanceId,
        phone: maskPhone(normalizedPhone ?? null),
      });
    }
  }

  return finalize(!!persistedMessage);
};

export const __testing = {
  processStandardInboundEvent,
};

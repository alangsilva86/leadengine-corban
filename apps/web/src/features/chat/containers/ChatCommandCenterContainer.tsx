import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { ChatCommandCenter } from '../ChatCommandCenter.jsx';
import type { NotesMutationVariables } from '../api/useNotesMutation.js';
import type { SendMessageMutationVariables, ChatMessageMetadata, ChatAttachmentMetadata } from '../api/useSendMessage.js';
import type { TicketAssignMutationVariables } from '../api/useTicketAssignMutation.js';
import type { TicketStatusMutationVariables } from '../api/useTicketStatusMutation.js';
import useChatController from '../hooks/useChatController.js';
import useManualConversationFlow from '../hooks/useManualConversationFlow';
import useTicketFieldUpdaters from '../hooks/useTicketFieldUpdaters';
import useWhatsAppAvailability from '../hooks/useWhatsAppAvailability';
import useOnlineStatus from '../hooks/useOnlineStatus.js';
import useOptionalAuthUser from '../hooks/useOptionalAuthUser.js';
import useContactDeepLink from '../hooks/useContactDeepLink.js';
import useMetaAssets from '../hooks/useMetaAssets.js';
import { isMetaTicket, resolveMetaChannel } from '../utils/metaChannel.js';
import { isTicketClosed, isWhatsAppTicket } from '../components/ConversationArea/utils/presentation.js';
import { useMediaQuery } from '@/hooks/use-media-query.js';
import emitInboxTelemetry from '../utils/telemetry.js';
import useTicketStageMutation from '../api/useTicketStageMutation.js';
import useUpdateDealFields from '../api/useUpdateDealFields.js';
import { hasDealData, isDealRouteMissing, toDealRequestBody } from '../utils/deal.js';
import { getTicketLeadStage } from '../utils/leadStage.js';
import {
  LEAD_STAGE_DEFINITIONS,
  canTransitionLeadStage,
  getLeadStageTransitionBlockReason,
  type LeadStage,
} from '@/features/crm/utils/lead-stage';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { getTenantId } from '@/lib/auth.js';
import { apiGet, apiPost } from '@/lib/api.js';
import LossReasonDialog from '../components/ConversationArea/LossReasonDialog.jsx';
import { LOSS_REASONS, LOSS_REASON_HELPERS, isLossReasonCode } from '../components/ConversationArea/lossReasons.js';

const AI_MODE_VALUES = ['assist', 'auto', 'manual'] as const;

const CHANNEL_FILTER_OPTIONS = [
  { value: 'WHATSAPP', label: 'WhatsApp' },
  { value: 'MESSENGER', label: 'Messenger' },
  { value: 'INSTAGRAM', label: 'Instagram' },
];

type AiMode = (typeof AI_MODE_VALUES)[number];

const DEFAULT_AI_MODE: AiMode = 'assist';

const isAiMode = (value: unknown): value is AiMode =>
  typeof value === 'string' && (AI_MODE_VALUES as readonly string[]).includes(value);

const normalizeAiMode = (value: unknown): AiMode | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toLowerCase();

  if (normalized === 'autonomous') {
    return 'auto';
  }

  if (isAiMode(normalized)) {
    return normalized;
  }

  return null;
};

const resolveTicketAiMode = (ticket: unknown): AiMode | null => {
  if (!ticket || typeof ticket !== 'object') {
    return null;
  }

  const candidates = [
    (ticket as any)?.automation?.mode,
    (ticket as any)?.metadata?.aiMode,
    (ticket as any)?.metadata?.automationMode,
    (ticket as any)?.aiMode,
  ];

  for (const candidate of candidates) {
    const normalized = normalizeAiMode(candidate);
    if (normalized) {
      return normalized;
    }
  }

  return null;
};

const resolveTicketAiConfidence = (ticket: unknown): number | null => {
  if (!ticket || typeof ticket !== 'object') {
    return null;
  }

  const candidates = [
    (ticket as any)?.automation?.confidence,
    (ticket as any)?.metadata?.aiConfidence,
    (ticket as any)?.metadata?.automationConfidence,
    (ticket as any)?.aiConfidence,
    (ticket as any)?.confidence,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }

  return null;
};

type AttachmentLike = {
  id?: string | null;
  name?: string | null;
  size?: number | null;
  type?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
  mediaUrl?: string | null;
  mediaMimeType?: string | null;
  mediaFileName?: string | null;
  mediaSize?: number | null;
};

type TemplateLike = {
  id?: string | null;
  name?: string | null;
  label?: string | null;
  body?: string | null;
  content?: string | null;
};

type QueueAlertLike = {
  timestamp?: number | null;
  payload?: { instanceId?: string | null } | null;
};

interface SendMessageInput {
  content?: string | null;
  attachments?: AttachmentLike[] | null;
  template?: TemplateLike | null;
  caption?: string | null;
  instanceId?: string | null;
  instanceLabel?: string | null;
  defaultInstanceId?: string | null;
}

const inferMessageTypeFromMime = (mimeType: unknown) => {
  if (typeof mimeType !== 'string') {
    return 'DOCUMENT';
  }

  const normalized = mimeType.toLowerCase();

  if (normalized.startsWith('image/')) {
    return 'IMAGE';
  }
  if (normalized.startsWith('video/')) {
    return 'VIDEO';
  }
  if (normalized.startsWith('audio/')) {
    return 'AUDIO';
  }

  return 'DOCUMENT';
};

const normalizeTicketString = (value: unknown): string | null => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
};

const resolveTicketMetadataField = (ticket: any, key: string): string | null => {
  if (!ticket || typeof ticket !== 'object') {
    return null;
  }
  const metadata = (ticket as any).metadata;
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }
  return normalizeTicketString((metadata as Record<string, unknown>)[key]);
};

const resolveTicketSourceInstance = (ticket: any): string | null => {
  const metadataSource = resolveTicketMetadataField(ticket, 'sourceInstance');
  if (metadataSource) {
    return metadataSource;
  }
  const metadataInstance = resolveTicketMetadataField(ticket, 'instanceId');
  if (metadataInstance) {
    return metadataInstance;
  }
  return normalizeTicketString((ticket as any)?.instanceId);
};

const resolveTicketCampaignId = (ticket: any): string | null => {
  const metadataCampaignId = resolveTicketMetadataField(ticket, 'campaignId');
  if (metadataCampaignId) {
    return metadataCampaignId;
  }
  return normalizeTicketString((ticket as any)?.lead?.campaignId);
};

const resolveTicketCampaignName = (ticket: any): string | null => {
  const metadataCampaignName = resolveTicketMetadataField(ticket, 'campaignName');
  if (metadataCampaignName) {
    return metadataCampaignName;
  }
  const leadCampaignName = normalizeTicketString((ticket as any)?.lead?.campaignName);
  if (leadCampaignName) {
    return leadCampaignName;
  }
  return normalizeTicketString((ticket as any)?.lead?.campaign?.name);
};

const resolveTicketProductType = (ticket: any): string | null => {
  return resolveTicketMetadataField(ticket, 'productType');
};

const resolveTicketStrategy = (ticket: any): string | null => {
  return resolveTicketMetadataField(ticket, 'strategy');
};

const buildFilterOptions = (tickets: any[]) => {
  const instanceMap = new Map<string, string>();
  const campaignMap = new Map<string, { value: string; label: string }>();
  const productMap = new Map<string, string>();
  const strategyMap = new Map<string, string>();

  for (const ticket of tickets) {
    const instanceId = resolveTicketSourceInstance(ticket);
    if (instanceId) {
      const key = instanceId.toLowerCase();
      if (!instanceMap.has(key)) {
        instanceMap.set(key, instanceId);
      }
    }

    const campaignId = resolveTicketCampaignId(ticket);
    const campaignName = resolveTicketCampaignName(ticket);
    const campaignValue = campaignId ?? campaignName;
    if (campaignValue) {
      const key = campaignId ? `id:${campaignId.toLowerCase()}` : `name:${campaignValue.toLowerCase()}`;
      if (!campaignMap.has(key)) {
        const label = campaignName ?? campaignValue;
        campaignMap.set(key, { value: campaignId ?? campaignValue, label });
      }
    }

    const productType = resolveTicketProductType(ticket);
    if (productType) {
      const key = productType.toLowerCase();
      if (!productMap.has(key)) {
        productMap.set(key, productType);
      }
    }

    const strategy = resolveTicketStrategy(ticket);
    if (strategy) {
      const key = strategy.toLowerCase();
      if (!strategyMap.has(key)) {
        strategyMap.set(key, strategy);
      }
    }
  }

  const sortByLabel = (a: { label: string }, b: { label: string }) =>
    a.label.localeCompare(b.label, 'pt-BR', { sensitivity: 'base' });

  return {
    instanceOptions: Array.from(instanceMap.values())
      .sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }))
      .map((value) => ({ value, label: value })),
    campaignOptions: Array.from(campaignMap.values()).sort(sortByLabel),
    productTypeOptions: Array.from(productMap.values())
      .sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }))
      .map((value) => ({ value, label: value })),
    strategyOptions: Array.from(strategyMap.values())
      .sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }))
      .map((value) => ({ value, label: value })),
  };
};

export interface ChatCommandCenterContainerProps {
  tenantId?: string | null;
  currentUser?: { id?: string | null } | null;
}

export const ChatCommandCenterContainer = ({ tenantId: tenantIdProp, currentUser: currentUserProp }: ChatCommandCenterContainerProps) => {
  const authUser = useOptionalAuthUser() as { id?: string | null; name?: string | null; role?: string | null } | null;
  const currentUser = currentUserProp ?? authUser ?? null;
  const isAdmin = ((currentUserProp as { role?: string | null } | null | undefined)?.role ?? authUser?.role ?? null) === 'ADMIN';
  const tenantId = tenantIdProp ?? getTenantId() ?? 'demo-tenant';
  // Em telas estreitas a lista é a primeira tela: nada abre sozinho.
  const isWideLayout = useMediaQuery('(min-width: 1024px)');
  const isOnline = useOnlineStatus();
  const controller = useChatController({ tenantId, currentUser, autoSelect: isWideLayout });
  const selectedTicket = controller.selectedTicket ?? null;
  const selectedContact = selectedTicket?.contact ?? null;
  const selectedLead = selectedTicket?.lead ?? null;
  const selectedTicketIdValue = selectedTicket?.id ?? controller.selectedTicketId ?? null;
  const selectedTicketKey = selectedTicketIdValue == null ? null : String(selectedTicketIdValue);

  const [isBulkLossDialogOpen, setBulkLossDialogOpen] = useState(false);
  const [isBulkLossSubmitting, setBulkLossSubmitting] = useState(false);

  const [globalAiMode, setGlobalAiMode] = useState<AiMode>(DEFAULT_AI_MODE);
  const [isAiModeReady, setIsAiModeReady] = useState(false);
  const [aiModesByTicket, setAiModesByTicket] = useState<Record<string, AiMode>>({});
  const [aiModesByQueue, setAiModesByQueue] = useState<Record<string, AiMode>>({});
  const selectedTicketQueueId = selectedTicket?.queueId ?? null;

  useEffect(() => {
    let isMounted = true;
    setIsAiModeReady(false);
    setAiModesByTicket((previous) => (Object.keys(previous).length > 0 ? {} : previous));
    setAiModesByQueue((previous) => (Object.keys(previous).length > 0 ? {} : previous));

    const loadAiMode = async () => {
      try {
        const response = await apiGet('/api/ai/mode');
        const payload = response as any;
        const fetchedMode =
          normalizeAiMode(payload?.mode) ?? normalizeAiMode(payload?.data?.mode);
        if (isMounted && fetchedMode) {
          setGlobalAiMode(fetchedMode);
        }

        if (selectedTicketQueueId) {
          try {
            const queueResponse = await apiGet(`/api/ai/mode?queueId=${encodeURIComponent(selectedTicketQueueId)}`);
            const queuePayload = queueResponse as any;
            const queueMode =
              normalizeAiMode(queuePayload?.mode) ?? normalizeAiMode(queuePayload?.data?.mode);
            if (isMounted && queueMode) {
              setAiModesByQueue((prev) =>
                prev[selectedTicketQueueId] === queueMode ? prev : { ...prev, [selectedTicketQueueId]: queueMode }
              );
            }
          } catch (queueError) {
            console.debug('Falha ao obter modo de IA da fila', {
              queueId: selectedTicketQueueId,
              error: queueError,
            });
          }
        }
      } catch (error) {
        console.debug('Falha ao obter modo de IA', { error });
      } finally {
        if (isMounted) {
          setIsAiModeReady(true);
        }
      }
    };

    void loadAiMode();

    return () => {
      isMounted = false;
    };
  }, [tenantId, selectedTicketQueueId]);

  const ticketAiMode = useMemo(() => resolveTicketAiMode(selectedTicket), [selectedTicket]);
  const aiConfidence = useMemo(() => resolveTicketAiConfidence(selectedTicket), [selectedTicket]);

  const aiMode = useMemo(() => {
    if (!selectedTicketKey) {
      return ticketAiMode ?? globalAiMode ?? DEFAULT_AI_MODE;
    }

    const queueMode = selectedTicketQueueId ? aiModesByQueue[selectedTicketQueueId] : null;

    return (
      aiModesByTicket[selectedTicketKey] ??
      ticketAiMode ??
      queueMode ??
      globalAiMode ??
      DEFAULT_AI_MODE
    );
  }, [aiModesByQueue, aiModesByTicket, globalAiMode, selectedTicketKey, selectedTicketQueueId, ticketAiMode]);

  const persistAiMode = useCallback(
    async (mode: AiMode, queueId: string | null) => {
      try {
        const body: Record<string, unknown> = { mode };
        if (queueId) {
          body.queueId = queueId;
        }
        await apiPost('/api/ai/mode', body);
      } catch (error) {
        console.debug('Falha ao persistir modo de IA', { mode, queueId, error });
      }
    },
    [],
  );

  const updateAiModePreference = useCallback(
    (mode: AiMode, queueId: string | null) => {
      if (queueId) {
        setAiModesByQueue((prev) =>
          prev[queueId] === mode ? prev : { ...prev, [queueId]: mode }
        );
      } else {
        setGlobalAiMode((current) => (current === mode ? current : mode));
      }

      void persistAiMode(mode, queueId);
    },
    [persistAiMode],
  );

  const setAiModeForTicket = useCallback(
    (mode: AiMode, queueId: string | null) => {
      if (selectedTicketKey) {
        setAiModesByTicket((previous) => {
          const current = previous[selectedTicketKey];
          if (current === mode) {
            return previous;
          }
          return { ...previous, [selectedTicketKey]: mode };
        });
      }

      updateAiModePreference(mode, queueId);
    },
    [selectedTicketKey, updateAiModePreference],
  );

  const handleAiModeChange = useCallback(
    (mode: AiMode) => {
      if (!isAiModeReady) {
        return;
      }

      setAiModeForTicket(mode, selectedTicketQueueId ?? null);
      if (selectedTicketIdValue != null) {
        emitInboxTelemetry('chat.ai.mode.select', {
          ticketId: selectedTicketIdValue,
          mode,
        });
      }
    },
    [isAiModeReady, selectedTicketIdValue, selectedTicketQueueId, setAiModeForTicket],
  );

  const handleAiTakeOver = useCallback(() => {
    if (selectedTicketIdValue == null || !isAiModeReady) {
      return;
    }

    setAiModeForTicket('manual', selectedTicketQueueId ?? null);
    emitInboxTelemetry('chat.ai.mode.take_over', {
      ticketId: selectedTicketIdValue,
      mode: 'manual',
    });
  }, [isAiModeReady, selectedTicketIdValue, selectedTicketQueueId, setAiModeForTicket]);

  const handleAiGiveBack = useCallback(() => {
    if (selectedTicketIdValue == null || !isAiModeReady) {
      return;
    }

    setAiModeForTicket('auto', selectedTicketQueueId ?? null);
    emitInboxTelemetry('chat.ai.mode.give_back', {
      ticketId: selectedTicketIdValue,
      mode: 'auto',
    });
  }, [isAiModeReady, selectedTicketIdValue, selectedTicketQueueId, setAiModeForTicket]);

  const manualConversation = useManualConversationFlow({ controller });
  const openManualConversationDialog = manualConversation.openDialog;
  const manualConversationOpen = manualConversation.isDialogOpen;
  // `/inbox?contactId=...` (links "Abrir conversa" do CRM/Contatos).
  const contactLink = useContactDeepLink({ enabled: Boolean(tenantId), onSelectTicket: controller.selectTicket });
  const contactLinkContact = (contactLink.contact ?? null) as { name?: string | null; phone?: string | null } | null;
  const availability = useWhatsAppAvailability({ selectedTicketId: controller.selectedTicketId, isAdmin });
  const selectedIsMeta = isMetaTicket(selectedTicket);
  // Páginas/contas do Instagram conectadas: "via @conta", faixa de desconexão e filtro por canal.
  const metaAssets = useMetaAssets({ enabled: Boolean(tenantId) });

  // "Chamar no WhatsApp" (janela do Messenger/Instagram fechada): abre a conversa de WhatsApp do contato, se já
  // houver uma aberta na lista; senão, o fluxo de nova conversa com o telefone preenchido; sem esse fluxo, o contato.
  const [whatsAppPrefillPhone, setWhatsAppPrefillPhone] = useState<string | null>(null);
  const [whatsAppDialogPending, setWhatsAppDialogPending] = useState(false);
  // O diálogo só aplica o telefone padrão enquanto está fechado: abre no render seguinte ao preenchimento.
  useEffect(() => {
    if (!whatsAppDialogPending) return;
    setWhatsAppDialogPending(false);
    openManualConversationDialog?.();
  }, [openManualConversationDialog, whatsAppDialogPending]);

  useEffect(() => {
    if (!manualConversationOpen && !whatsAppDialogPending) {
      setWhatsAppPrefillPhone(null);
    }
  }, [manualConversationOpen, whatsAppDialogPending]);

  const handleStartWhatsAppConversation = useCallback(
    (ticket: any) => {
      const contactId = ticket?.contact?.id ?? ticket?.contactId ?? null;
      const phone = typeof ticket?.contact?.phone === 'string' ? ticket.contact.phone.trim() : '';
      emitInboxTelemetry('chat.meta.call_on_whatsapp', { ticketId: ticket?.id ?? null, contactId });

      const listed = (Array.isArray(controller.allTickets) ? controller.allTickets : controller.tickets ?? []) as any[];
      const existing = contactId
        ? listed.find(
            (entry) =>
              entry?.id !== ticket?.id &&
              (entry?.contact?.id ?? entry?.contactId) === contactId &&
              !isMetaTicket(entry) &&
              isWhatsAppTicket(entry) &&
              !isTicketClosed(entry),
          )
        : null;
      if (existing?.id) {
        controller.selectTicket(existing.id);
        return;
      }
      if (phone && manualConversation.isAvailable) {
        setWhatsAppPrefillPhone(phone);
        setWhatsAppDialogPending(true);
        return;
      }
      if (contactId) {
        window.location.assign(`/contacts/${encodeURIComponent(contactId)}`);
      }
    },
    [controller, manualConversation.isAvailable],
  );

  const fieldUpdaters = useTicketFieldUpdaters({
    controller,
    selectedTicket,
    selectedContact,
    selectedLead,
    currentUser: currentUser ?? null,
  });

  const sendMessage = useCallback(
    async ({
      content,
      attachments = [],
      template,
      caption,
      instanceId,
      instanceLabel,
      defaultInstanceId,
    }: SendMessageInput) => {
      const files = Array.isArray(attachments) ? attachments : [];
      const trimmed = (content ?? '').trim();
      if (!trimmed && files.length === 0 && !template) {
        return false;
      }

      const metadata: ChatMessageMetadata = {};

      if (files.length > 0) {
        const normalizedAttachments = files.reduce<ChatAttachmentMetadata[]>((list, file) => {
          const normalizedMime = file?.mimeType ?? file?.mediaMimeType ?? file?.type ?? null;
          const normalizedName = file?.fileName ?? file?.mediaFileName ?? file?.name ?? null;
          const attachment: ChatAttachmentMetadata = {};

          if (file?.id) {
            attachment.id = file.id;
          }
          const resolvedName = file?.name ?? normalizedName ?? undefined;
          if (typeof resolvedName === 'string' && resolvedName.length > 0) {
            attachment.name = resolvedName;
          }
          const resolvedSize = file?.size ?? file?.mediaSize;
          if (typeof resolvedSize === 'number' && Number.isFinite(resolvedSize)) {
            attachment.size = resolvedSize;
          }
          if (file?.type) {
            attachment.type = file.type;
          }
          if (normalizedMime) {
            attachment.mimeType = normalizedMime;
          }
          if (normalizedName) {
            attachment.fileName = normalizedName;
          }
          if (file?.mediaUrl) {
            attachment.mediaUrl = file.mediaUrl;
          }

          if (Object.keys(attachment).length > 0) {
            list.push(attachment);
          }

          return list;
        }, []);

        if (normalizedAttachments.length > 0) {
          metadata.attachments = normalizedAttachments;
        }
      }

      if (template) {
        const templateMetadata: NonNullable<ChatMessageMetadata['template']> = {
          id: template.id ?? template.name ?? 'template',
          label: template.label ?? template.name ?? template.id ?? 'template',
        };

        const templateBody = template.body ?? template.content ?? null;
        if (typeof templateBody === 'string') {
          templateMetadata.body = templateBody;
        }

        metadata.template = templateMetadata;
      }

      const hasAttachments = files.length > 0;
      const payloadContent = hasAttachments
        ? trimmed || '[Anexo enviado]'
        : trimmed || metadata.template?.body || metadata.template?.label || (template ? 'Template enviado' : '');
      const normalizedCaption = hasAttachments ? caption ?? (trimmed.length > 0 ? trimmed : undefined) : caption;

      const [primaryAttachment] = files;
      const primaryMetadata = metadata.attachments?.[0];

      const mutationPayload: SendMessageMutationVariables = {
        content: payloadContent,
      };

      if (controller.selectedTicketId !== undefined) {
        mutationPayload.ticketId = controller.selectedTicketId;
      }

      if (metadata.attachments || metadata.template) {
        mutationPayload.metadata = metadata;
      }

      const whatsappMetadataSource =
        metadata.whatsapp && typeof metadata.whatsapp === 'object'
          ? (metadata.whatsapp as Record<string, unknown>)
          : {};
      const whatsappMetadata: Record<string, unknown> = { ...whatsappMetadataSource };

      if (instanceId) {
        mutationPayload.instanceId = instanceId;
        whatsappMetadata.instanceId = instanceId;
        if (instanceLabel) {
          whatsappMetadata.instanceLabel = instanceLabel;
        }
        if (defaultInstanceId && instanceId !== defaultInstanceId) {
          whatsappMetadata.instanceOverride = instanceId;
          whatsappMetadata.defaultInstanceId = defaultInstanceId;
        } else if (defaultInstanceId && whatsappMetadata.defaultInstanceId === undefined) {
          whatsappMetadata.defaultInstanceId = defaultInstanceId;
        }
      } else if (defaultInstanceId && whatsappMetadata.defaultInstanceId === undefined) {
        whatsappMetadata.defaultInstanceId = defaultInstanceId;
      }

      const ticketSourceInstance = resolveTicketSourceInstance(selectedTicket);
      const resolvedSourceInstance =
        instanceLabel ??
        instanceId ??
        (defaultInstanceId && typeof defaultInstanceId === 'string' ? defaultInstanceId : null) ??
        ticketSourceInstance;
      if (resolvedSourceInstance && metadata.sourceInstance === undefined) {
        metadata.sourceInstance = resolvedSourceInstance;
      }

      const enrichmentMetadata = {
        campaignId: resolveTicketCampaignId(selectedTicket),
        campaignName: resolveTicketCampaignName(selectedTicket),
        productType: resolveTicketProductType(selectedTicket),
        strategy: resolveTicketStrategy(selectedTicket),
      } as const;

      (Object.entries(enrichmentMetadata) as Array<
        [keyof typeof enrichmentMetadata, string | null]
      >).forEach(([key, value]) => {
        if (value && metadata[key as keyof ChatMessageMetadata] === undefined) {
          metadata[key as keyof ChatMessageMetadata] = value;
        }
      });

      if (Object.keys(whatsappMetadata).length > 0) {
        mutationPayload.metadata = {
          ...(mutationPayload.metadata ?? {}),
          whatsapp: whatsappMetadata,
        } as ChatMessageMetadata;
      }

      if (hasAttachments) {
        const mime =
          primaryAttachment?.mimeType ??
          primaryAttachment?.mediaMimeType ??
          primaryAttachment?.type ??
          primaryMetadata?.mimeType ??
          primaryMetadata?.type ??
          null;
        mutationPayload.type = inferMessageTypeFromMime(mime ?? undefined);
        const mediaUrl = primaryAttachment?.mediaUrl ?? primaryMetadata?.mediaUrl ?? undefined;
        if (mediaUrl !== undefined) {
          mutationPayload.mediaUrl = mediaUrl ?? null;
        }
        if (mime) {
          mutationPayload.mediaMimeType = mime;
        }
        const mediaFileName =
          primaryAttachment?.fileName ??
          primaryAttachment?.mediaFileName ??
          primaryAttachment?.name ??
          primaryMetadata?.fileName ??
          null;
        if (mediaFileName) {
          mutationPayload.mediaFileName = mediaFileName;
        }
        if (normalizedCaption !== undefined) {
          mutationPayload.caption = normalizedCaption ?? null;
        }
      } else if (normalizedCaption !== undefined) {
        mutationPayload.caption = normalizedCaption ?? null;
      }

      try {
        const result = await controller.sendMessageMutation.mutateAsync(mutationPayload);
        if (result?.error) {
          // Messenger/Instagram e WhatsApp passam pelo mesmo aviso; os códigos META_* têm texto próprio.
          availability.notifyOutboundError(result.error, result.error.message ?? 'Não foi possível enviar a mensagem.');
          return false;
        }
        availability.resetAvailability();
        emitInboxTelemetry('chat.outbound_message', {
          ticketId: controller.selectedTicketId,
          hasTemplate: Boolean(template),
          hasAttachments,
        });
        return true;
      } catch (error: any) {
          const normalizedPayloadError = error?.payload?.error ?? error?.error ?? null;
          const fallbackMessage =
            normalizedPayloadError?.recoveryHint ??
            normalizedPayloadError?.message ??
            error?.message ??
            'Erro inesperado ao enviar';
          const outboundError = normalizedPayloadError
            ? {
                ...(typeof error === 'object' && error !== null ? error : {}),
                message: fallbackMessage,
                payload: {
                  ...(typeof error?.payload === 'object' && error?.payload !== null ? error.payload : {}),
                  error: normalizedPayloadError,
                  requestId:
                    error?.payload?.requestId ?? normalizedPayloadError.requestId ?? null,
                  recoveryHint:
                    error?.payload?.recoveryHint ?? normalizedPayloadError.recoveryHint ?? null,
                },
              }
            : error;
          availability.notifyOutboundError(outboundError, fallbackMessage);
          emitInboxTelemetry('chat.outbound_error', {
            ticketId: controller.selectedTicketId,
            error: normalizedPayloadError?.code ?? error?.message,
            hasTemplate: Boolean(template),
          });
        return false;
      }
    },
    [availability, controller, selectedTicket]
  );

  const createNote = useCallback(
    (body: string) => {
      const payload: NotesMutationVariables = { ticketId: controller.selectedTicketId, body };
      controller.notesMutation.mutate(
        payload,
        {
          onSuccess: () => {
            toast.success('Nota registrada');
          },
          onError: (error: any) => {
            toast.error('Erro ao registrar nota', { description: error?.message });
            emitInboxTelemetry('chat.note.autosave_error', {
              ticketId: controller.selectedTicketId,
              message: error?.message,
            });
          },
        }
      );
    },
    [controller]
  );

  const stageMutation = useTicketStageMutation();

  /**
   * Mudança de etapa do lead feita no Inbox. O backend sincroniza o lead (CRM) e as outras conversas
   * abertas do contato; aqui a tela muda na hora e volta se a API recusar.
   */
  const handleStageChange = useCallback(
    async (target: LeadStage) => {
      const ticket = selectedTicket as { id?: string | null } | null;
      if (!ticket?.id) return;
      const current = getTicketLeadStage(ticket);
      if (current === target) return;

      const blocked = getLeadStageTransitionBlockReason(current, target);
      if (blocked) {
        toast.error('Não é possível mudar a etapa do lead', { description: blocked });
        return;
      }

      emitInboxTelemetry('chat.lead.stage_change', { ticketId: ticket.id, fromStage: current, toStage: target });
      try {
        await stageMutation.mutateAsync({ ticketId: ticket.id, stage: target });
        toast.success(`Lead em ${LEAD_STAGE_DEFINITIONS[target].label}`, {
          description: 'Etapa atualizada no CRM e nas conversas deste contato.',
        });
      } catch (error) {
        toast.error('Não foi possível mudar a etapa do lead', {
          description: getFriendlyErrorMessage(error, 'Tente de novo em instantes.'),
        });
      }
    },
    [selectedTicket, stageMutation]
  );

  const stageVariables = stageMutation.variables as { ticketId?: string; stage?: LeadStage } | undefined;
  const pendingStage =
    stageMutation.isPending && stageVariables && selectedTicket?.id && stageVariables.ticketId === selectedTicket.id
      ? stageVariables.stage ?? null
      : null;

  /** Resultado da conversa também fecha o lead: ganho → Ganho, perda → Perdido (quando a regra do funil permite). */
  const syncLeadStageForOutcome = useCallback(
    async (ticket: { id?: string | null } | null | undefined, target: LeadStage, lossReason?: string) => {
      if (!ticket?.id) return;
      const current = getTicketLeadStage(ticket);
      if (current === target || !canTransitionLeadStage(current, target)) return;
      await stageMutation.mutateAsync({
        ticketId: ticket.id,
        stage: target,
        // Código do motivo (sem_margem, numero_errado, falecido…): acompanha a etapa "Perdido".
        ...(target === 'perdido' && isLossReasonCode(lossReason) ? { lossReason } : {}),
      });
    },
    [stageMutation]
  );

  const dealMutation = useUpdateDealFields(selectedLead?.id ? { leadId: selectedLead.id } : undefined);

  /**
   * Dados do negócio fechado (parcela, valor liberado, prazo, produto, banco) → PATCH /api/leads/:id/deal.
   * Vai ANTES da mudança para "Ganho", para que o lead já esteja completo quando a etapa mudar.
   * Devolve um aviso quando os dados não puderam ser gravados mas o resultado pode seguir.
   */
  const saveDealForOutcome = useCallback(
    async (deal: Record<string, unknown> | undefined): Promise<string | null> => {
      const data = toDealRequestBody(deal);
      if (!hasDealData(data)) return null;
      const leadId = selectedLead?.id ?? null;
      if (!leadId) return 'Esta conversa não tem lead no funil; os dados do negócio não foram gravados.';
      try {
        await dealMutation.mutateAsync({ targetLeadId: leadId, data });
        return null;
      } catch (error) {
        if (isDealRouteMissing(error)) {
          return 'Parcela, valor liberado, prazo, produto e banco não puderam ser gravados neste lead.';
        }
        throw error;
      }
    },
    [dealMutation, selectedLead?.id]
  );

  const registerResult = useCallback(
    async ({
      outcome,
      reason,
      lossReason,
      deal,
    }: {
      outcome: string;
      reason?: string;
      lossReason?: string;
      deal?: Record<string, unknown>;
    }) => {
      if (!controller.selectedTicketId) return;

      const payload: TicketStatusMutationVariables = {
        ticketId: controller.selectedTicketId,
        status: outcome === 'won' ? 'RESOLVED' : 'CLOSED',
      };

      if (typeof reason === 'string') {
        payload.reason = reason.length > 0 ? reason : null;
      }
      // O código também acompanha o fechamento: vale quando o lead já estava em "Perdido" e a etapa não muda.
      if (outcome !== 'won' && isLossReasonCode(lossReason)) {
        payload.lossReason = lossReason;
      }

      try {
        const dealWarning = outcome === 'won' ? await saveDealForOutcome(deal) : null;
        await syncLeadStageForOutcome(selectedTicket, outcome === 'won' ? 'ganho' : 'perdido', lossReason);
        await controller.statusMutation.mutateAsync(payload);
        if (dealWarning) {
          toast.warning('Resultado registrado sem os dados do negócio', { description: dealWarning });
        } else {
          toast.success('Resultado registrado.');
        }
      } catch (error: any) {
        toast.error('Não foi possível concluir. Tente novamente.', {
          description: getFriendlyErrorMessage(error, 'Tente de novo em instantes.'),
        });
        throw error;
      }
    },
    [controller, saveDealForOutcome, selectedTicket, syncLeadStageForOutcome]
  );


  const handleBulkLossConfirm = useCallback(
    async ({ reason, notes }: { reason: string; notes?: string }) => {
      const ticketIds = controller.selectedTicketIds ?? [];
      if (ticketIds.length === 0) {
        toast.error('Selecione ao menos uma conversa para registrar perda.');
        return;
      }

      const reasonLabel = LOSS_REASON_HELPERS[reason] ?? reason;
      const finalReason = notes ? `${reasonLabel} — ${notes}` : reasonLabel;

      setBulkLossSubmitting(true);
      try {
        const listed = (controller.tickets ?? []) as Array<{ id?: string | null }>;
        for (const ticketId of ticketIds) {
          await syncLeadStageForOutcome(listed.find((entry) => entry?.id === ticketId) ?? { id: ticketId }, 'perdido', reason);
          await controller.statusMutation.mutateAsync({
            ticketId,
            status: 'CLOSED',
            reason: finalReason,
            ...(isLossReasonCode(reason) ? { lossReason: reason } : {}),
          });
        }

        const message =
          ticketIds.length === 1
            ? 'Perda registrada para 1 conversa.'
            : `Perda registrada para ${ticketIds.length} conversas.`;
        toast.success(message);
        controller.clearTicketSelection();
        setBulkLossDialogOpen(false);
      } catch (error: any) {
        toast.error('Não foi possível concluir. Tente novamente.', {
          description: getFriendlyErrorMessage(error, 'Tente de novo em instantes.'),
        });
      } finally {
        setBulkLossSubmitting(false);
      }
    },
    [controller, syncLeadStageForOutcome],
  );

  const assignToMe = useCallback(
    (ticket?: { id?: string | null }, targetUserId?: string | null) => {
      const ticketId = ticket?.id ?? controller.selectedTicketId;
      if (!ticketId) {
        toast.error('Selecione uma conversa para atribuir', {
          description: 'Abra uma conversa antes de definir o responsável.',
        });
        return;
      }

      const resolvedUserId = targetUserId ?? currentUser?.id ?? null;
      if (!resolvedUserId) {
        toast.error('Informe o responsável pela conversa', {
          description: 'Escolha um agente ou entre novamente para assumir a conversa.',
        });
        return;
      }

      const payload: TicketAssignMutationVariables = {
        ticketId,
        userId: resolvedUserId,
      };
      controller.assignMutation.mutate(payload, {
        onSuccess: () =>
          toast.success(resolvedUserId === currentUser?.id ? 'Você assumiu a conversa.' : 'Conversa atribuída.'),
        onError: (error: any) => toast.error('Não foi possível atribuir a conversa.', { description: error?.message }),
      });
    },
    [controller, currentUser?.id]
  );

  const handleScheduleFollowUp = useCallback(() => {
    toast.info('Agendar follow-up', {
      description: 'Conecte um calendário para programar o próximo contato.',
    });
    emitInboxTelemetry('chat.follow_up.requested', {
      ticketId: controller.selectedTicketId,
    });
  }, [controller.selectedTicketId]);

  const handleSendSms = useCallback(
    (phoneNumber: string) => {
      if (!phoneNumber) return;
      emitInboxTelemetry('chat.sms.triggered', {
        ticketId: controller.selectedTicketId,
        phoneNumber,
      });
    },
    [controller.selectedTicketId]
  );

  const handleEditContact = useCallback(
    (contactId: string) => {
      if (!contactId) return;
      emitInboxTelemetry('chat.contact.edit_requested', {
        ticketId: controller.selectedTicketId,
        contactId,
      });
      window.location.assign(`/contacts/${encodeURIComponent(contactId)}`);
    },
    [controller.selectedTicketId]
  );

  const handleReopen = useCallback(async () => {
    const ticketId = controller.selectedTicketId;
    if (!ticketId) return;
    try {
      await controller.statusMutation.mutateAsync({ ticketId, status: 'OPEN' });
      toast.success('Conversa reaberta.');
    } catch (error: any) {
      toast.error('Não foi possível reabrir a conversa.', { description: error?.message });
    }
  }, [controller]);

  const handleCreateNextStep = useCallback(
    async ({ description, dueAt }: { description: string; dueAt?: string }) => {
      const contactId = controller.selectedTicket?.contact?.id;
      const ticketId = controller.selectedTicketId;
      if (!contactId || !description) {
        toast.error('Preencha a descrição do próximo passo.');
        return;
      }

      try {
        const payload = {
          description,
          type: 'follow_up',
          dueAt: dueAt ? new Date(dueAt).toISOString() : undefined,
          metadata: {
            ticketId,
          },
        };
        const response = await apiPost(`/api/contacts/${contactId}/tasks`, payload);
        toast.success('Próximo passo registrado');
        emitInboxTelemetry('chat.next_step.created', {
          ticketId,
          contactId,
          dueAt: payload.dueAt,
        });
        return response?.data ?? response ?? null;
      } catch (error: any) {
        const message = error?.message ?? 'Não foi possível criar o próximo passo.';
        toast.error('Não foi possível criar o próximo passo', { description: message });
        emitInboxTelemetry('chat.next_step.error', {
          ticketId,
          contactId,
          message,
        });
        throw error;
      }
    },
    [controller]
  );

  const handleRegisterCallResult = useCallback(
    ({ outcome, notes }: { outcome: string; notes?: string }) => {
      const ticketId = controller.selectedTicketId;
      emitInboxTelemetry('chat.call.result_logged', {
        ticketId,
        outcome,
      });
      toast.success('Resultado da chamada registrado');
      if (notes) {
        createNote(`📞 ${outcome}: ${notes}`);
      }
    },
    [controller.selectedTicketId, createNote]
  );

  // Filtro por canal só quando a empresa usa Messenger/Instagram (ativo conectado ou conversa desses canais na lista).
  const showChannelFilter =
    metaAssets.hasMessagingAssets ||
    Boolean(controller.filters?.channel) ||
    (controller.tickets ?? []).some((ticket: unknown) => resolveMetaChannel(ticket) !== null);

  const metrics = controller.metrics;
  const filters = controller.filters;
  const filterOptionSets = useMemo(
    () => buildFilterOptions(controller.tickets ?? []),
    [controller.tickets]
  );

  // Fila padrão ausente: vira um aviso dentro da lista (não um toast que some).
  const queueMissing = Array.isArray(controller.queueAlerts)
    ? (controller.queueAlerts as QueueAlertLike[]).length > 0
    : false;

  // Atualização silenciosa: o próprio botão mostra o progresso e erros aparecem na lista.
  const handleManualSync = useCallback(() => {
    void controller.ticketsQuery?.refetch?.({ cancelRefetch: false, throwOnError: false });
  }, [controller.ticketsQuery]);

  const canAssign = Boolean(selectedTicket);
  const canScheduleFollowUp = Boolean(selectedTicket);
  const canRegisterResult = Boolean(selectedTicket);

  const conversationAssignHandler = canAssign
    ? (ticketArg?: { id?: string | null }, targetUserId?: string | null) =>
        assignToMe(ticketArg ?? selectedTicket ?? undefined, targetUserId ?? null)
    : undefined;
  const conversationScheduleFollowUpHandler = canScheduleFollowUp ? handleScheduleFollowUp : undefined;
  const conversationRegisterResultHandler = canRegisterResult ? registerResult : undefined;
  const conversationRegisterCallResultHandler = selectedTicket ? handleRegisterCallResult : undefined;

  const bulkSelectedTicketIds = controller.selectedTicketIds ?? [];
  const hasBulkSelection = bulkSelectedTicketIds.length > 0;

  const manualConversationProps = {
    isAvailable: manualConversation.isAvailable,
    isOpen: manualConversation.isDialogOpen,
    onOpenChange: manualConversation.setDialogOpen,
    onSubmit: manualConversation.onSubmit,
    onSuccess: (...args: any[]) => {
      contactLink.dismiss();
      return (manualConversation.onSuccess as any)?.(...args);
    },
    isPending: manualConversation.isPending,
    error: manualConversation.error,
    unavailableReason: manualConversation.unavailableReason,
    openDialog: manualConversation.openDialog,
    defaultPhone:
      whatsAppPrefillPhone ?? (contactLink.status === 'not-found' ? contactLinkContact?.phone ?? '' : ''),
  };

  const ticketsQueryState = controller.ticketsQuery ?? {};
  const hasActiveFilters = Boolean(
    (filters?.search ?? '').trim() ||
      controller.quickFilter ||
      (filters?.state && filters.state !== 'open') ||
      filters?.instanceId ||
      filters?.campaignId ||
      filters?.productType ||
      filters?.strategy ||
      filters?.stage ||
      filters?.channel,
  );

  const queueListProps = {
    tickets: controller.tickets,
    selectedTicketId: controller.selectedTicketId,
    selectedTicketIds: bulkSelectedTicketIds,
    onSelectTicket: controller.selectTicket,
    onToggleTicketSelection: controller.toggleTicketSelection,
    onClearSelection: controller.clearTicketSelection,
    loading: Boolean(ticketsQueryState.isFetching),
    isInitialLoading: Boolean(ticketsQueryState.isLoading),
    error: ticketsQueryState.isError && !(controller.tickets ?? []).length ? ticketsQueryState.error : null,
    onRetry: handleManualSync,
    onRefresh: handleManualSync,
    typingAgents: controller.typingIndicator?.agentsTyping ?? [],
    metrics,
    currentUser,
    total: controller.totalTickets,
    loadedCount: Array.isArray(controller.allTickets) ? controller.allTickets.length : (controller.tickets ?? []).length,
    hasMore: Boolean(controller.hasMoreTickets),
    isLoadingMore: Boolean(controller.isLoadingMoreTickets),
    onLoadMore: controller.loadMoreTickets,
    hasActiveFilters,
    onClearFilters: () => {
      controller.setQuickFilter?.(null);
      controller.setSearch?.('');
      controller.setFilters?.({
        state: 'open',
        instanceId: null,
        campaignId: null,
        productType: null,
        strategy: null,
        stage: null,
        channel: null,
      });
    },
    queueMissing,
    contactLink:
      contactLink.status === 'loading' || contactLink.status === 'not-found' || contactLink.status === 'error'
        ? {
            status: contactLink.status,
            contactName: contactLinkContact?.name ?? null,
            onStartConversation: manualConversation.isAvailable ? manualConversation.openDialog : undefined,
            onDismiss: contactLink.dismiss,
          }
        : null,
    onBulkRegisterLoss: () => setBulkLossDialogOpen(true),
    bulkActionPending: isBulkLossSubmitting,
    bulkActionsDisabled: isBulkLossSubmitting || !hasBulkSelection,
  };

  const filterToolbarProps = {
    search: filters.search ?? '',
    onSearchChange: controller.setSearch,
    filters,
    onFiltersChange: controller.setFilters,
    loading: Boolean(ticketsQueryState.isFetching),
    onRefresh: handleManualSync,
    total: controller.totalTickets,
    quickFilter: controller.quickFilter ?? null,
    onQuickFilterChange: controller.setQuickFilter,
    canFilterMine: Boolean(currentUser?.id),
    instanceOptions: filterOptionSets.instanceOptions,
    campaignOptions: filterOptionSets.campaignOptions,
    productTypeOptions: filterOptionSets.productTypeOptions,
    strategyOptions: filterOptionSets.strategyOptions,
    channelOptions: showChannelFilter ? CHANNEL_FILTER_OPTIONS : [],
    onStartManualConversation: manualConversation.isAvailable ? manualConversation.openDialog : undefined,
    manualConversationPending: manualConversation.isPending,
    manualConversationUnavailableReason: manualConversation.unavailableReason,
  };

  const conversationAreaProps = {
    ticket: controller.selectedTicket,
    conversation: controller.conversation,
    messagesQuery: controller.messagesQuery,
    onSendMessage: sendMessage,
    onCreateNote: createNote,
    onReopen: selectedTicket ? handleReopen : undefined,
    onBack: () => controller.selectTicket(null),
    onCreateNextStep: handleCreateNextStep,
    onRegisterResult: conversationRegisterResultHandler,
    onRegisterCallResult: conversationRegisterCallResultHandler,
    onAssign: conversationAssignHandler,
    onScheduleFollowUp: conversationScheduleFollowUpHandler,
    onSendSMS: handleSendSms,
    onEditContact: handleEditContact,
    isRegisteringResult: controller.statusMutation.isPending,
    typingIndicator: controller.typingIndicator,
    isSending: controller.sendMessageMutation.isPending,
    sendError: controller.sendMessageMutation.error,
    // "WhatsApp não configurado" não bloqueia conversas do Messenger/Instagram.
    composerDisabled: selectedIsMeta ? false : availability.composerDisabled,
    composerDisabledReason: selectedIsMeta ? null : availability.unavailableReason,
    metaAssets: metaAssets.assetsById,
    onStartWhatsAppConversation: handleStartWhatsAppConversation,
    composerNotice: availability.notice,
    onContactFieldSave: fieldUpdaters.onContactFieldSave,
    onDealFieldSave: fieldUpdaters.onDealFieldSave,
    nextStepValue: fieldUpdaters.nextStepValue,
    onNextStepSave: fieldUpdaters.onNextStepSave,
    onStageChange: selectedTicket ? handleStageChange : undefined,
    pendingStage,
    aiMode,
    aiConfidence,
    aiModeChangeDisabled: !isAiModeReady,
	    onTakeOver: selectedTicket && isAiModeReady ? handleAiTakeOver : undefined,
	    onGiveBackToAi: selectedTicket && isAiModeReady ? handleAiGiveBack : undefined,
	    onAiModeChange: selectedTicket && isAiModeReady ? handleAiModeChange : undefined,
	  };

  return (
    <>
      <ChatCommandCenter
        currentUser={currentUser}
        hasSelection={Boolean(selectedTicket)}
        onBackToList={() => controller.selectTicket(null)}
        connection={{
          online: isOnline,
          connected: controller.realtime?.connected !== false,
          status: controller.realtime?.status ?? 'connected',
          onRetry: () => {
            controller.realtime?.reconnect?.();
            handleManualSync();
          },
        }}
        manualConversation={manualConversationProps}
        queueList={queueListProps}
        filterToolbar={filterToolbarProps}
        conversationArea={conversationAreaProps}
      />
      <LossReasonDialog
        open={isBulkLossDialogOpen}
        onOpenChange={setBulkLossDialogOpen}
        options={LOSS_REASONS}
        onConfirm={handleBulkLossConfirm}
        isSubmitting={isBulkLossSubmitting}
      />
    </>
  );
};

export default ChatCommandCenterContainer;

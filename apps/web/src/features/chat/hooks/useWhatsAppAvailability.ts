import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { resolveWhatsAppErrorCopy } from '../../whatsapp/utils/whatsapp-error-codes.js';
import { resolveMetaSendError } from '../utils/metaChannel.js';

interface WhatsAppErrorPayloadLike {
  code?: string | null;
  recoveryHint?: string | null;
  requestId?: string | null;
  error?: {
    code?: string | null;
    recoveryHint?: string | null;
    requestId?: string | null;
    queuedMessageId?: string | null;
    details?: Record<string, unknown> | null;
  } | null;
}

interface WhatsAppErrorLike {
  payload?: WhatsAppErrorPayloadLike | null;
  error?: { code?: string | null; details?: Record<string, unknown> | null } | null;
  code?: string | null;
  message?: string | null;
  requestId?: string | null;
  details?: Record<string, unknown> | null;
}

interface UseWhatsAppAvailabilityInput {
  selectedTicketId?: string | null;
  /** Administradores recebem o atalho para Configurações → Proteção do WhatsApp. */
  isAdmin?: boolean;
}

type ErrorCopy = {
  code: string | null;
  title: string | null;
  description: string | null;
  /** Linha extra dos bloqueios de política: "Próxima janela: seg 09:00". */
  detail?: string | null;
  kind?: string;
};

export type ComposerNotice = ErrorCopy & {
  requestId?: string | null;
  action?: string | null;
  actionLabel?: string | null;
  /** Link interno para a ação (ex.: "/channels"). */
  actionHref?: string | null;
  /** `policy` = bloqueio da Proteção do WhatsApp (aviso), não falha. */
  tone?: 'error' | 'policy';
  queuedMessageId?: string | null;
  timestamp?: string;
};

// Só oferecemos "Reconectar ao WhatsApp" quando a falha é de conexão do número/broker.
const CONNECTION_ERROR_CODES = new Set([
  'BROKER_ERROR',
  'BROKER_TIMEOUT',
  'BROKER_NOT_CONFIGURED',
  'INSTANCE_NOT_CONNECTED',
  'INSTANCE_DISCONNECTED',
  'WHATSAPP_NOT_CONFIGURED',
]);

const isConnectionError = (code: string | null | undefined) =>
  typeof code === 'string' && (CONNECTION_ERROR_CODES.has(code) || code.startsWith('BROKER_') || code.startsWith('INSTANCE_'));

// Bloqueios ligados ao estado do número: a página de números mostra a "Saúde do número".
const NUMBER_HEALTH_CODES = new Set(['NUMBER_RESTRICTED', 'NUMBER_TOO_NEW', 'OUTREACH_DAILY_CAP_REACHED', 'OUTREACH_PACING']);

const pickString = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
};

const pickDetails = (error: WhatsAppErrorLike | null | undefined): Record<string, unknown> | null => {
  const candidates = [error?.payload?.error?.details, error?.error?.details, error?.details];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') return candidate;
  }
  return null;
};

const resolvePolicyAction = (code: string | null, isAdmin: boolean) => {
  if (code && NUMBER_HEALTH_CODES.has(code)) {
    return { actionLabel: 'Ver saúde do número', actionHref: '/channels' };
  }
  if (code === 'OUTREACH_DISABLED' && isAdmin) {
    return { actionLabel: 'Abrir configurações', actionHref: '/settings/outreach' };
  }
  return { actionLabel: null, actionHref: null };
};

export const useWhatsAppAvailability = ({ selectedTicketId, isAdmin = false }: UseWhatsAppAvailabilityInput) => {
  const [unavailability, setUnavailability] = useState<ComposerNotice | null>(null);
  const [notice, setNotice] = useState<ComposerNotice | null>(null);

  useEffect(() => {
    setUnavailability(null);
    setNotice(null);
  }, [selectedTicketId]);

  const resetAvailability = useCallback(() => {
    setUnavailability(null);
    setNotice(null);
  }, []);

  const notifyOutboundError = useCallback(
    (error: WhatsAppErrorLike | null | undefined, fallbackMessage: string): ComposerNotice => {
      const fallback = fallbackMessage || 'Não foi possível enviar a mensagem.';
      const timestampNow = new Date().toISOString();

      // Messenger/Instagram: janela fechada (409 META_WINDOW_CLOSED) ou recusa da Meta (502 META_SEND_FAILED + issue).
      const metaError = resolveMetaSendError(error) as
        | (ErrorCopy & { tone: 'error' | 'policy'; actionLabel: string | null; actionHref: string | null })
        | null;
      if (metaError) {
        if (metaError.tone === 'policy') {
          toast.warning(metaError.title ?? 'Envio não permitido agora', { description: metaError.description ?? fallback });
        } else {
          toast.error(metaError.title ?? 'Mensagem não enviada', { description: metaError.description ?? fallback });
        }
        const banner: ComposerNotice = {
          code: metaError.code,
          title: metaError.title,
          description: metaError.description ?? fallback,
          detail: null,
          kind: metaError.kind ?? 'meta',
          tone: metaError.tone,
          requestId: pickString(error?.payload?.error?.requestId, error?.payload?.requestId, error?.requestId),
          action: null,
          actionLabel: metaError.actionLabel,
          actionHref: metaError.actionHref,
          queuedMessageId: null,
          timestamp: timestampNow,
        };
        setNotice(banner);
        setUnavailability(null);
        return banner;
      }
      const rawCode = pickString(error?.payload?.code, error?.payload?.error?.code, error?.error?.code, error?.code);
      const details = pickDetails(error);
      const copy = resolveWhatsAppErrorCopy(rawCode, error?.message ?? fallback, details) as ErrorCopy;
      const timestamp = new Date().toISOString();

      // Bloqueio de política (consentimento, horário, limites): aviso com o porquê, nunca "erro de conexão".
      if (copy.kind === 'policy') {
        const title = copy.title ?? 'Envio não permitido agora';
        const description = copy.description ?? fallback;
        const detail = copy.detail ?? null;
        toast.warning(title, { description: detail ? `${description} ${detail}.` : description });
        const banner: ComposerNotice = {
          ...copy,
          title,
          description,
          detail,
          tone: 'policy',
          requestId: null,
          action: null,
          ...resolvePolicyAction(copy.code, isAdmin),
          queuedMessageId: null,
          timestamp,
        };
        setNotice(banner);
        setUnavailability(null);
        return banner;
      }

      const title = copy.title ?? 'Mensagem não enviada';
      const recoveryHint = pickString(error?.payload?.recoveryHint, error?.payload?.error?.recoveryHint);
      const requestId = pickString(error?.payload?.error?.requestId, error?.payload?.requestId, error?.requestId);
      const description = recoveryHint ?? copy.description ?? fallback;
      const enrichedDescription = requestId ? `${description} (ID: ${requestId})` : description;

      toast.error(title, { description: enrichedDescription });

      const offerReconnect = isConnectionError(copy.code);
      const banner: ComposerNotice = {
        ...copy,
        title,
        description: enrichedDescription,
        tone: 'error',
        requestId,
        action: offerReconnect ? 'refresh_instances' : null,
        actionLabel: offerReconnect ? 'Reconectar ao WhatsApp' : null,
        queuedMessageId: pickString(error?.payload?.error?.queuedMessageId),
        timestamp,
      };

      setNotice(banner);
      setUnavailability(copy.code === 'BROKER_NOT_CONFIGURED' ? banner : null);

      return banner;
    },
    [isAdmin]
  );

  return {
    unavailableReason: unavailability,
    composerDisabled: Boolean(unavailability),
    notice,
    notifyOutboundError,
    resetAvailability,
  } as const;
};

export type UseWhatsAppAvailabilityReturn = ReturnType<typeof useWhatsAppAvailability>;

export default useWhatsAppAvailability;

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { OutboundMessageResponse } from '@ticketz/contracts';

import { useManualConversationLauncher } from './useManualConversationLauncher.js';
import { resolveOutreachErrorFromError } from '../../../lib/outreach-errors.js';

const MANUAL_CONVERSATION_TOAST_ID = 'manual-conversation';

interface ChatControllerLike {
  selectedTicketId?: string | null;
  ticketsQuery?: {
    refetch?: (options?: { cancelRefetch?: boolean; throwOnError?: boolean }) => Promise<unknown>;
  };
  selectTicket?: (ticketId: string) => void;
}

interface ManualConversationPayload {
  phone: string;
  message: string;
  instanceId: string;
  /** Registro de consentimento (POST /api/contacts/:id/consents) enviado antes da primeira mensagem. */
  consent?: Record<string, unknown> | null;
  /** Campos do INSS (PATCH /api/contacts/:id). */
  inss?: { isInssBeneficiary: boolean; inssBenefitGrantedAt: string | null } | null;
}

interface ManualConversationResult {
  ticket?: { id?: string | null } | null;
  ticketId?: string | null;
  message?: { ticketId?: string | null } | null;
  contact?: { id?: string | null } | null;
  outboundResponse?: OutboundMessageResponse | null;
}

interface UseManualConversationFlowInput {
  controller: ChatControllerLike;
}

export const useManualConversationFlow = ({ controller }: UseManualConversationFlowInput) => {
  const [isDialogOpen, setDialogOpen] = useState(false);
  const launcher = useManualConversationLauncher();

  useEffect(() => {
    if (!launcher.isAvailable) {
      setDialogOpen(false);
    }
  }, [launcher.isAvailable]);

  // Ao fechar o diálogo, esquece a recusa anterior: reabrir não pode mostrar o bloqueio de outra tentativa
  // (ex.: "Início de conversas desativado" depois que o admin já ativou, ou o horário de outro contato).
  const resetLauncherRef = useRef(launcher.reset);
  resetLauncherRef.current = launcher.reset;
  const wasOpenRef = useRef(isDialogOpen);
  useEffect(() => {
    if (wasOpenRef.current && !isDialogOpen) {
      resetLauncherRef.current?.();
    }
    wasOpenRef.current = isDialogOpen;
  }, [isDialogOpen]);

  const openDialog = useCallback(() => setDialogOpen(true), []);
  const closeDialog = useCallback(() => setDialogOpen(false), []);

  const unavailableFallbackMessage = useMemo(
    () =>
      launcher.unavailableReason ??
      'Fluxo manual indisponível no momento. Utilize os canais oficiais de abertura ou tente novamente em instantes.',
    [launcher.unavailableReason]
  );

  const handleSubmit = useCallback(
    async (payload: ManualConversationPayload) => {
      if (!launcher.isAvailable) {
        toast.error(unavailableFallbackMessage, {
          id: MANUAL_CONVERSATION_TOAST_ID,
          position: 'bottom-right',
        });
        throw new Error(unavailableFallbackMessage);
      }

      toast.loading('Iniciando conversa…', {
        id: MANUAL_CONVERSATION_TOAST_ID,
        position: 'bottom-right',
      });

      try {
        const result = await launcher.launch(payload);
        return result;
      } catch (error) {
        // Bloqueio da Proteção do WhatsApp: aviso com o porquê (e quando tentar de novo), não "erro".
        const policy = resolveOutreachErrorFromError(error);
        if (policy) {
          toast.warning(policy.title, {
            id: MANUAL_CONVERSATION_TOAST_ID,
            description: policy.detail ? `${policy.description} ${policy.detail}.` : policy.description,
            position: 'bottom-right',
          });
          throw error;
        }

        const message = error instanceof Error ? error.message : 'Não foi possível iniciar a conversa.';
        const description = launcher.unavailableReason && launcher.unavailableReason !== message ? launcher.unavailableReason : undefined;

        toast.error(message, {
          id: MANUAL_CONVERSATION_TOAST_ID,
          description,
          position: 'bottom-right',
        });

        throw error;
      }
    },
    [launcher, unavailableFallbackMessage]
  );

  const handleSuccess = useCallback(
    async (result: ManualConversationResult | null) => {
      toast.success('Conversa iniciada', {
        id: MANUAL_CONVERSATION_TOAST_ID,
        duration: 2500,
        position: 'bottom-right',
      });

      closeDialog();

      const ticketId =
        result?.ticketId ??
        result?.ticket?.id ??
        result?.message?.ticketId ??
        null;

      try {
        await controller.ticketsQuery?.refetch?.({ cancelRefetch: false });
      } catch (error) {
        console.error('Falha ao recarregar tickets após iniciar conversa manual', error);
      }

      if (ticketId && typeof controller.selectTicket === 'function') {
        controller.selectTicket(ticketId);
      }

      return result;
    },
    [closeDialog, controller.selectTicket, controller.ticketsQuery]
  );

  return {
    isDialogOpen,
    setDialogOpen,
    openDialog,
    closeDialog,
    onSubmit: handleSubmit,
    onSuccess: handleSuccess,
    isPending: launcher.isPending,
    error: launcher.error,
    isAvailable: launcher.isAvailable,
    unavailableReason: launcher.unavailableReason,
  } as const;
};

export type UseManualConversationFlowReturn = ReturnType<typeof useManualConversationFlow>;

export default useManualConversationFlow;

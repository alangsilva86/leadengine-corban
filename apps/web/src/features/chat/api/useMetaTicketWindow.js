import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@/lib/api.js';
import { useRealtimeEvent } from '@/lib/realtime/useRealtime.js';

export const META_WINDOW_REFETCH_MS = 60 * 1000;
export const META_WINDOW_TICK_MS = 30 * 1000;

export const metaTicketWindowQueryKey = (ticketId) => ['meta', 'ticket-window', ticketId ?? null];

const isClientError = (error) => {
  const status = typeof error?.status === 'number' ? error.status : null;
  return status !== null && status >= 400 && status < 500;
};

/**
 * Janela de resposta de uma conversa do Messenger/Instagram (docs/meta-channels.md §5.3).
 * Consulta a API ao abrir, a cada 60 s e quando chega mensagem do cliente nesta conversa; entre consultas,
 * `now` avança a cada 30 s para a contagem regressiva. Erros (403, 503…) não bloqueiam nada: `data` fica `null`.
 */
export const useMetaTicketWindow = ({ ticketId, enabled = true, lastInboundAt = null } = {}) => {
  const active = Boolean(enabled && ticketId);

  const query = useQuery({
    queryKey: metaTicketWindowQueryKey(ticketId),
    queryFn: async () => {
      const payload = await apiGet(`/api/integrations/meta/tickets/${encodeURIComponent(ticketId)}/window`);
      const data = payload?.data ?? payload ?? null;
      return data && typeof data === 'object' ? data : null;
    },
    enabled: active,
    refetchInterval: active ? META_WINDOW_REFETCH_MS : false,
    refetchOnWindowFocus: true,
    staleTime: 15 * 1000,
    retry: (failureCount, error) => !isClientError(error) && failureCount < 2,
  });

  const { refetch } = query;
  const refresh = useCallback(() => {
    if (!active) return undefined;
    return refetch({ cancelRefetch: false, throwOnError: false });
  }, [active, refetch]);

  // Mensagem nova do cliente reabre/estende a janela.
  useRealtimeEvent(
    'messages.new',
    (payload) => {
      const eventTicketId = payload?.ticketId ?? payload?.message?.ticketId ?? null;
      if (!eventTicketId || String(eventTicketId) !== String(ticketId)) return;
      const direction = String(payload?.message?.direction ?? payload?.direction ?? '').toUpperCase();
      if (direction && direction !== 'INBOUND') return;
      void refresh();
    },
    { enabled: active },
  );

  // O ticket também é atualizado pelo realtime/polling do Inbox: nova mensagem recebida → consulta de novo.
  const lastInboundRef = useRef(lastInboundAt);
  useEffect(() => {
    if (lastInboundRef.current === lastInboundAt) return;
    lastInboundRef.current = lastInboundAt;
    if (lastInboundAt) void refresh();
  }, [lastInboundAt, refresh]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), META_WINDOW_TICK_MS);
    return () => clearInterval(interval);
  }, [active, query.dataUpdatedAt]);

  return {
    data: active && !query.isError ? query.data ?? null : null,
    isLoading: active && query.isLoading,
    isError: active && query.isError,
    error: query.error ?? null,
    now,
    refresh,
  };
};

export default useMetaTicketWindow;

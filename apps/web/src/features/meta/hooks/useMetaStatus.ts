import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useRealtimeEvent } from '@/lib/realtime/useRealtime.js';

import { metaApi, metaQueryKeys } from '../api';
import type { MetaAssetView, MetaStatus } from '../types';

export const EMPTY_META_STATUS: MetaStatus = {
  configured: false,
  leadsLoginAvailable: false,
  humanAgentEnabled: false,
  assets: [],
  attention: 0,
};

/**
 * Estado da integração (ativos conectados, contagem de atenção). Atualiza sozinho com `meta.asset.updated`
 * (verificação de saúde, desconexão pela Meta) e quando o usuário volta para a aba (pode ter mexido na Meta).
 */
export const useMetaStatus = ({ enabled = true }: { enabled?: boolean } = {}) => {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: metaQueryKeys.status(),
    queryFn: metaApi.getStatus,
    enabled,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: true,
  });

  useRealtimeEvent(
    'meta.asset.updated',
    (payload: { asset?: MetaAssetView } | MetaAssetView | null) => {
      const asset = (payload && 'asset' in payload ? payload.asset : payload) as MetaAssetView | null | undefined;
      if (asset?.id) {
        // Atualiza a linha na hora; a contagem de atenção vem do servidor em seguida.
        queryClient.setQueryData<MetaStatus>(metaQueryKeys.status(), (current) =>
          current
            ? { ...current, assets: current.assets.map((item) => (item.id === asset.id ? { ...item, ...asset } : item)) }
            : current,
        );
      }
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.status() });
    },
    { enabled },
  );

  const refresh = useCallback(() => query.refetch(), [query]);

  return {
    status: query.data ?? EMPTY_META_STATUS,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    hasData: query.data !== undefined,
    refresh,
  };
};

export default useMetaStatus;

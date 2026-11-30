import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiGet } from '@/lib/api.js';
import { useRealtimeEvent } from '@/lib/realtime/useRealtime.js';

export const META_ASSET_UPDATED_EVENT = 'meta.asset.updated';

const isAssetView = (value) => Boolean(value) && typeof value === 'object' && typeof value.id === 'string' && value.id;

const indexAssets = (assets) => {
  const byId = {};
  if (!Array.isArray(assets)) return byId;
  assets.forEach((asset) => {
    if (isAssetView(asset)) byId[asset.id] = asset;
  });
  return byId;
};

/**
 * Páginas e contas do Instagram conectadas (docs/meta-channels.md §5.1), para o Inbox mostrar "via @conta" e a faixa
 * "Instagram desconectado". Lê `GET /api/integrations/meta/status` uma vez ao montar e acompanha o evento
 * `meta.asset.updated` do tenant. Sem permissão (403) ou com a integração fora do ar (503): fica sem dados — só o
 * evento em tempo real (que chega para todos do tenant) alimenta o mapa.
 */
export const useMetaAssets = ({ enabled = true } = {}) => {
  const [statusAssets, setStatusAssets] = useState({});
  const [liveAssets, setLiveAssets] = useState({});
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const payload = await apiGet('/api/integrations/meta/status');
        const data = payload?.data ?? payload ?? null;
        if (!cancelled) setStatusAssets(indexAssets(data?.assets));
      } catch {
        // 403 (atendente), 503 (integração desligada) ou rede: a faixa e o "via" simplesmente não aparecem.
        if (!cancelled) setStatusAssets({});
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const handleAssetUpdated = useCallback((payload) => {
    const asset = payload?.asset ?? payload;
    if (!isAssetView(asset)) return;
    setLiveAssets((current) => ({ ...current, [asset.id]: { ...(current[asset.id] ?? {}), ...asset } }));
  }, []);

  useRealtimeEvent(META_ASSET_UPDATED_EVENT, handleAssetUpdated, { enabled });

  const assetsById = useMemo(() => {
    const merged = { ...statusAssets };
    Object.entries(liveAssets).forEach(([id, asset]) => {
      merged[id] = { ...(merged[id] ?? {}), ...asset };
    });
    return merged;
  }, [liveAssets, statusAssets]);

  const hasMessagingAssets = useMemo(
    () => Object.values(assetsById).some((asset) => asset?.messagingEnabled !== false),
    [assetsById],
  );

  return { assetsById, hasMessagingAssets, loaded };
};

export default useMetaAssets;

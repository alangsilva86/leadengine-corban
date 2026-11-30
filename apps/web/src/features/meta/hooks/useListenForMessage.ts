import { useCallback, useEffect, useRef, useState } from 'react';

import { metaApi } from '../api';

export type ListenPhase = 'idle' | 'listening' | 'received' | 'timeout' | 'skipped';

export const LISTEN_INTERVAL_MS = 3000;
export const LISTEN_TIMEOUT_MS = 2 * 60 * 1000;

type Options = {
  assetIds: string[];
  enabled: boolean;
  intervalMs?: number;
  timeoutMs?: number;
  listen?: typeof metaApi.listen;
};

/**
 * "Mande uma mensagem para a Página agora": consulta `/assets/:id/listen` a cada 3 s, por até 2 min.
 * Para no primeiro ativo que recebeu algo (`receivedAssetId`).
 */
export const useListenForMessage = ({
  assetIds,
  enabled,
  intervalMs = LISTEN_INTERVAL_MS,
  timeoutMs = LISTEN_TIMEOUT_MS,
  listen = metaApi.listen,
}: Options) => {
  const [phase, setPhase] = useState<ListenPhase>('idle');
  const [receivedAssetId, setReceivedAssetId] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const sinceRef = useRef<string>(new Date().toISOString());
  const key = assetIds.join(',');

  useEffect(() => {
    if (!enabled || assetIds.length === 0) {
      setPhase('idle');
      return undefined;
    }
    sinceRef.current = new Date(Date.now() - 5000).toISOString();
    setPhase('listening');
    setReceivedAssetId(null);
    let cancelled = false;
    let inFlight = false;
    const startedAt = Date.now();

    const tick = async () => {
      if (cancelled || inFlight) return;
      if (Date.now() - startedAt >= timeoutMs) {
        cancelled = true;
        clearInterval(interval);
        setPhase('timeout');
        return;
      }
      inFlight = true;
      try {
        const results = await Promise.all(
          assetIds.map((id) =>
            listen(id, sinceRef.current)
              .then((result) => ({ id, received: Boolean(result?.received) }))
              .catch(() => ({ id, received: false })),
          ),
        );
        const hit = results.find((item) => item.received);
        if (hit && !cancelled) {
          cancelled = true;
          clearInterval(interval);
          setReceivedAssetId(hit.id);
          setPhase('received');
        }
      } finally {
        inFlight = false;
      }
    };

    const interval = setInterval(() => void tick(), intervalMs);
    void tick();
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, round, intervalMs, timeoutMs]);

  const restart = useCallback(() => setRound((value) => value + 1), []);
  const skip = useCallback(() => setPhase('skipped'), []);

  return { phase: enabled ? phase : 'idle', receivedAssetId, restart, skip };
};

export default useListenForMessage;

import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchInstanceHealth } from '../api.js';

const REFRESH_MS = 2 * 60 * 1000;

/**
 * Saúde de cada número (GET /api/outreach/instances/:id/health), atualizada a cada 2 min.
 * @returns {{ byId: Record<string, { status: 'loading'|'ready'|'error', data: any }>, refresh: () => void }}
 */
export const useInstancesHealth = (instanceIds = []) => {
  const [byId, setById] = useState({});
  const idsKey = Array.isArray(instanceIds) ? [...new Set(instanceIds.filter(Boolean))].sort().join('|') : '';
  const activeRef = useRef(true);
  // Só a carga mais recente grava: uma resposta lenta (de outra lista de números ou de um ciclo anterior)
  // não sobrescreve um resultado mais novo.
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const ids = idsKey ? idsKey.split('|') : [];
    const requestId = ++requestRef.current;
    if (!ids.length) {
      setById({});
      return;
    }
    setById((current) =>
      Object.fromEntries(ids.map((id) => [id, current[id] ? current[id] : { status: 'loading', data: null }])),
    );
    const results = await Promise.all(
      ids.map((id) =>
        fetchInstanceHealth(id)
          .then((data) => [id, { status: 'ready', data }])
          .catch(() => [id, { status: 'error', data: null }]),
      ),
    );
    if (!activeRef.current || requestId !== requestRef.current) return;
    setById((current) => {
      // Só os números da lista atual (os removidos saem do mapa).
      const next = {};
      for (const [id, entry] of results) {
        // Falha pontual não apaga o último dado bom.
        next[id] = entry.status === 'error' && current[id]?.status === 'ready' ? current[id] : entry;
      }
      return next;
    });
  }, [idsKey]);

  useEffect(() => {
    activeRef.current = true;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      activeRef.current = false;
      clearInterval(timer);
    };
  }, [load]);

  return { byId, refresh: load };
};

export default useInstancesHealth;

import { useQuery } from '@tanstack/react-query';

import { apiGet } from '@/lib/api.js';

export type QueueOption = { id: string; name: string; isActive?: boolean; orderIndex?: number };

/** Filas de atendimento (mesma chave de cache da tela Configurações › Filas). */
export const useQueues = ({ enabled = true }: { enabled?: boolean } = {}) =>
  useQuery<QueueOption[]>({
    queryKey: ['settings', 'queues'],
    enabled,
    queryFn: async () => {
      const payload = await apiGet('/api/queues');
      const items = payload?.data?.items ?? payload?.data ?? [];
      return Array.isArray(items) ? items : [];
    },
    select: (items) =>
      [...items]
        .filter((item) => item && item.isActive !== false)
        .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0)),
  });

export default useQueues;

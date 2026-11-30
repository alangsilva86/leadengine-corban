import { useMutation, useQueryClient } from '@tanstack/react-query';

import { requestMarginRefresh } from '../api.js';
import { contactVinculosKey } from './useContactVinculos.js';

const patchRequestedAt = (data, vinculoId, requestedAt) => {
  if (!data || !Array.isArray(data.items)) return data;
  return {
    ...data,
    items: data.items.map((item) => (item.id === vinculoId ? { ...item, refreshRequestedAt: requestedAt } : item)),
  };
};

/**
 * Pede uma nova leitura da margem de um vínculo. Em caso de sucesso (ou de 409, quando a API informa a data do
 * pedido que já existe) grava `refreshRequestedAt` no cache; depois de recarregar, o valor vem da própria API.
 */
export const useMarginRefreshRequest = (contactId) => {
  const queryClient = useQueryClient();
  const key = contactVinculosKey(contactId);

  return useMutation({
    mutationKey: ['contacts', 'vinculos', 'refresh-request', contactId ?? null],
    mutationFn: ({ vinculoId }) => requestMarginRefresh({ contactId, vinculoId }),
    onSuccess: ({ requestedAt }, { vinculoId }) => {
      queryClient.setQueryData(key, (data) => patchRequestedAt(data, vinculoId, requestedAt));
    },
    onError: (error, { vinculoId }) => {
      if (error?.status !== 409) return;
      const existing = error?.payload?.error?.details?.requestedAt;
      if (typeof existing === 'string') {
        queryClient.setQueryData(key, (data) => patchRequestedAt(data, vinculoId, existing));
      } else {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });
};

export default useMarginRefreshRequest;

import { useQuery } from '@tanstack/react-query';

import { fetchContactVinculos } from '../api.js';

export const contactVinculosKey = (contactId) => ['contacts', 'vinculos', contactId ?? null];

/** Contato de outro tenant/inexistente (404) ou sem permissão (403): não adianta tentar de novo. */
const shouldRetry = (failureCount, error) => {
  const status = error?.status;
  if (status === 401 || status === 403 || status === 404) return false;
  return failureCount < 1;
};

/**
 * Vínculos e margens do contato (GET /api/contacts/:contactId/vinculos).
 * A mesma consulta alimenta o cartão de margem e os bloqueios de contato (supressão, óbito) da conversa.
 */
export const useContactVinculos = (contactId, { enabled = true } = {}) =>
  useQuery({
    queryKey: contactVinculosKey(contactId),
    enabled: Boolean(contactId) && enabled,
    queryFn: () => fetchContactVinculos(contactId),
    staleTime: 60_000,
    retry: shouldRetry,
  });

export default useContactVinculos;

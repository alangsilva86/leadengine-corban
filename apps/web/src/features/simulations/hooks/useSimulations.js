import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { contactVinculosKey } from '@/features/margens/hooks/useContactVinculos.js';

import { createSimulation, getFatorcardOptions, getFatorcardPotential, listRateTables, listSimulations } from '../api.js';

export const rateTablesKey = ['credit-simulations', 'rate-tables'];
export const simulationsKey = (contactId, vinculoId = null) => ['contacts', 'simulations', contactId ?? null, vinculoId ?? null];
const fatorcardOptionsKey = (contactId, vinculoId) => ['contacts', 'fatorcard-options', contactId, vinculoId];

const noRetryOnClientError = (failureCount, error) => {
  const status = error?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) return false;
  return failureCount < 1;
};

/** Tabelas de taxa do tenant (o atendente recebe só as ativas). */
export const useRateTables = ({ enabled = true } = {}) =>
  useQuery({ queryKey: rateTablesKey, queryFn: listRateTables, enabled, staleTime: 60_000, retry: noRetryOnClientError });

export const useFatorcardOptions = (contactId, vinculoId, enabled) =>
  useQuery({
    queryKey: fatorcardOptionsKey(contactId, vinculoId),
    queryFn: () => getFatorcardOptions({ contactId, vinculoId }),
    enabled: Boolean(enabled && contactId && vinculoId),
    retry: noRetryOnClientError,
  });

export const useFatorcardPotential = (termMonths, table, enabled) =>
  useQuery({
    queryKey: ['credit-simulations', 'fatorcard-potential', termMonths, table],
    queryFn: () => getFatorcardPotential({ termMonths, table }),
    enabled,
    retry: noRetryOnClientError,
  });

/** Histórico das simulações de um vínculo do contato. */
export const useVinculoSimulations = (contactId, vinculoId, { enabled = true } = {}) =>
  useQuery({
    queryKey: simulationsKey(contactId, vinculoId),
    queryFn: () => listSimulations({ contactId, vinculoId }),
    enabled: Boolean(contactId) && Boolean(vinculoId) && enabled,
    staleTime: 30_000,
    retry: noRetryOnClientError,
  });

/**
 * Grava uma simulação. Depois de gravar, o histórico é atualizado; se a API recusar por causa da margem ou da
 * tabela, os dados que a tela usou estão velhos e são buscados de novo.
 */
export const useCreateSimulation = (contactId) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['contacts', 'simulations', 'create', contactId ?? null],
    mutationFn: ({ vinculoId, ...body }) => createSimulation({ contactId, vinculoId, ...body }),
    onSuccess: (simulation, { vinculoId }) => {
      if (simulation?.id) {
        queryClient.setQueryData(simulationsKey(contactId, vinculoId), (current) =>
          Array.isArray(current) ? [simulation, ...current.filter((item) => item.id !== simulation.id)] : [simulation],
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['contacts', 'simulations', contactId ?? null] });
    },
    onError: (error, { vinculoId, fatorcard }) => {
      const code = error?.payload?.error?.code;
      if (code === 'INSTALLMENT_ABOVE_MARGIN' || code === 'MARGIN_UNAVAILABLE' || code === 'VINCULO_SUPPRESSED' || code === 'CONTACT_DECEASED') {
        void queryClient.invalidateQueries({ queryKey: contactVinculosKey(contactId) });
      }
      if (typeof code === 'string' && (code.startsWith('RATE_TABLE_') || code === 'TERM_OUTSIDE_RATE_TABLE')) {
        void queryClient.invalidateQueries({ queryKey: rateTablesKey });
      }
      if (fatorcard && (error?.status === 409 || code === 'MARGIN_UNAVAILABLE' || code === 'INSTALLMENT_ABOVE_MARGIN')) {
        void queryClient.invalidateQueries({ queryKey: fatorcardOptionsKey(contactId, vinculoId) });
      }
    },
  });
};

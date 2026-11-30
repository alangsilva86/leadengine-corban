import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useRealtimeEvent } from '@/lib/realtime/useRealtime.js';

import { metaApi, metaQueryKeys } from '../api';
import { resolveMetaProblem } from '../lib/errors';
import type { MetaLeadFormView, UpdateLeadFormInput } from '../types';

export const useLeadForms = (assetId: string | null, { enabled = true }: { enabled?: boolean } = {}) => {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: metaQueryKeys.forms(assetId ?? 'none'),
    queryFn: () => metaApi.listForms(assetId as string),
    enabled: enabled && Boolean(assetId),
    staleTime: 60 * 1000,
  });

  // Novo lead → contadores e "último lead" atualizados.
  useRealtimeEvent(
    'leads.updated',
    () => {
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.forms(assetId ?? 'none') });
    },
    { enabled: enabled && Boolean(assetId) },
  );

  const refreshFromMeta = useMutation({
    mutationFn: () => metaApi.listForms(assetId as string, { refresh: true }),
    onSuccess: (forms) => {
      queryClient.setQueryData(metaQueryKeys.forms(assetId ?? 'none'), forms);
      toast.success(forms.length === 1 ? '1 formulário encontrado.' : `${forms.length} formulários encontrados.`);
    },
    onError: (error) => {
      const problem = resolveMetaProblem(error, 'Não foi possível buscar os formulários');
      toast.error(problem.title, { description: problem.action });
    },
  });

  return { ...query, forms: query.data ?? [], refreshFromMeta };
};

/** Salvar formulário. Ligar/desligar é otimista; o restante espera a resposta (há validação no servidor). */
export const useUpdateLeadForm = (assetId: string) => {
  const queryClient = useQueryClient();
  const key = metaQueryKeys.forms(assetId);
  return useMutation({
    mutationFn: ({ formId, input }: { formId: string; input: UpdateLeadFormInput }) => metaApi.updateForm(formId, input),
    onMutate: async ({ formId, input }) => {
      if (Object.keys(input).length !== 1 || input.enabled === undefined) return { previous: undefined };
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<MetaLeadFormView[]>(key);
      queryClient.setQueryData<MetaLeadFormView[]>(key, (current) =>
        current?.map((form) => (form.id === formId ? { ...form, enabled: Boolean(input.enabled) } : form)),
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
    },
    onSuccess: (form) => {
      if (!form?.id) return;
      queryClient.setQueryData<MetaLeadFormView[]>(key, (current) =>
        current?.map((item) => (item.id === form.id ? { ...item, ...form } : item)),
      );
    },
  });
};

export const useMappingSuggestion = (formId: string | null) =>
  useQuery({
    queryKey: metaQueryKeys.mapping(formId ?? 'none'),
    queryFn: () => metaApi.getMappingSuggestion(formId as string),
    enabled: Boolean(formId),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

export const useBackfillPreview = (formId: string | null) =>
  useQuery({
    queryKey: metaQueryKeys.backfill(formId ?? 'none'),
    queryFn: () => metaApi.getBackfillPreview(formId as string),
    enabled: Boolean(formId),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

export const useIntakes = (formId: string | null) => {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: metaQueryKeys.intakes(formId ?? 'none'),
    queryFn: () => metaApi.listIntakes(formId as string, 20),
    enabled: Boolean(formId),
    staleTime: 15 * 1000,
  });
  useRealtimeEvent(
    'leads.updated',
    () => void queryClient.invalidateQueries({ queryKey: metaQueryKeys.intakes(formId ?? 'none') }),
    { enabled: Boolean(formId) },
  );
  return query;
};

export const useStartBackfill = (formId: string | null) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => metaApi.startBackfill(formId as string),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.intakes(formId ?? 'none') });
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.allForms() });
    },
  });
};

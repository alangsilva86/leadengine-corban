import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { metaApi, metaQueryKeys } from '../api';
import { resolveMetaProblem } from '../lib/errors';
import type { MetaAssetView, MetaStatus } from '../types';

const replaceAsset = (status: MetaStatus | undefined, asset: MetaAssetView): MetaStatus | undefined => {
  if (!status) return status;
  const assets = status.assets.map((item) => (item.id === asset.id ? asset : item));
  return { ...status, assets, attention: assets.filter((item) => item.status !== 'ACTIVE').length };
};

export const useAssetMutations = () => {
  const queryClient = useQueryClient();
  const key = metaQueryKeys.status();

  // Fila: otimista (a troca é instantânea e reversível).
  const updateAsset = useMutation({
    mutationFn: ({ assetId, input }: { assetId: string; input: Parameters<typeof metaApi.updateAsset>[1] }) =>
      metaApi.updateAsset(assetId, input),
    onMutate: async ({ assetId, input }) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<MetaStatus>(key);
      queryClient.setQueryData<MetaStatus>(key, (current) =>
        current ? { ...current, assets: current.assets.map((item) => (item.id === assetId ? { ...item, ...input } : item)) } : current,
      );
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
      const problem = resolveMetaProblem(error, 'Não foi possível salvar a alteração');
      toast.error(problem.title, { description: problem.action });
    },
    onSuccess: (asset) => {
      if (asset?.id) queryClient.setQueryData<MetaStatus>(key, (current) => replaceAsset(current, asset));
    },
  });

  const checkAsset = useMutation({
    mutationFn: (assetId: string) => metaApi.checkAsset(assetId),
    onSuccess: (asset) => {
      if (!asset?.id) return;
      queryClient.setQueryData<MetaStatus>(key, (current) => replaceAsset(current, asset));
      if (asset.status === 'ACTIVE') toast.success(`${asset.name} está funcionando.`);
      else if (asset.issue) toast.warning(asset.issue.title, { description: asset.issue.action });
    },
    onError: (error) => {
      const problem = resolveMetaProblem(error, 'Não foi possível verificar agora');
      toast.error(problem.title, { description: problem.action });
    },
  });

  const deleteAsset = useMutation({
    mutationFn: (assetId: string) => metaApi.deleteAsset(assetId),
    onSuccess: (_data, assetId) => {
      queryClient.setQueryData<MetaStatus>(key, (current) => {
        if (!current) return current;
        const assets = current.assets.filter((item) => item.id !== assetId);
        return { ...current, assets, attention: assets.filter((item) => item.status !== 'ACTIVE').length };
      });
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.all });
    },
  });

  return { updateAsset, checkAsset, deleteAsset };
};

export default useAssetMutations;

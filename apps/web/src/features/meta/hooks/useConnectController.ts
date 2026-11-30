import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';

import { metaQueryKeys } from '../api';
import { takeResumeContext } from '../lib/oauth';
import type { MetaAssetView, MetaLoginPurpose } from '../types';
import useMetaConnectFlow from './useMetaConnectFlow';

type Options = {
  assets: MetaAssetView[];
  /** Lê `?authorization=` / `?metaError=` (volta do "Continuar nesta aba") e `?connect=1`. */
  resumeFromUrl?: boolean;
  /** Só abre o assistente para quem pode escrever. */
  canManage: boolean;
  ready: boolean;
};

/** Abre/fecha a folha de conexão e retoma o fluxo quando a Meta devolve o usuário por redirecionamento. */
export const useConnectController = ({ assets, resumeFromUrl = false, canManage, ready }: Options) => {
  const queryClient = useQueryClient();
  const [open, setOpenState] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const handledRef = useRef<string | null>(null);

  const flow = useMetaConnectFlow({
    assets,
    onConnected: () => {
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.status() });
      void queryClient.invalidateQueries({ queryKey: metaQueryKeys.allForms() });
    },
  });

  const start = useCallback(
    (purpose: MetaLoginPurpose = 'messaging', assetId: string | null = null) => {
      if (!canManage) return;
      flow.begin(purpose, assetId);
      setOpenState(true);
    },
    [canManage, flow],
  );

  const setOpen = useCallback(
    (value: boolean) => {
      if (!value) flow.cancel();
      setOpenState(value);
    },
    [flow],
  );

  useEffect(() => {
    if (!resumeFromUrl || !ready) return;
    const authorizationId = searchParams.get('authorization');
    const metaError = searchParams.get('metaError');
    const connect = searchParams.get('connect');
    const signature = `${authorizationId}|${metaError}|${connect}`;
    if ((!authorizationId && !metaError && connect !== '1') || handledRef.current === signature) return;
    handledRef.current = signature;

    if (canManage && (authorizationId || metaError)) {
      const context = takeResumeContext();
      const purpose = context?.purpose ?? 'messaging';
      const reconnectAssetId = context?.reconnectAssetId ?? null;
      if (authorizationId) flow.resumeAuthorization(authorizationId, purpose, reconnectAssetId);
      else if (metaError) flow.resumeError(metaError, purpose, reconnectAssetId);
      setOpenState(true);
    } else if (connect === '1' && canManage) {
      flow.begin('messaging', null);
      setOpenState(true);
    }

    const next = new URLSearchParams(searchParams);
    next.delete('authorization');
    next.delete('metaError');
    next.delete('connect');
    setSearchParams(next, { replace: true });
  }, [canManage, flow, ready, resumeFromUrl, searchParams, setSearchParams]);

  return { open, setOpen, flow, start };
};

export default useConnectController;

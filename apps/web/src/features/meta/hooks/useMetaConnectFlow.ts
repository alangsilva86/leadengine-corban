import { useCallback, useEffect, useReducer, useRef } from 'react';

import { metaApi as defaultApi, type MetaApi } from '../api';
import { resolveMetaProblem, resolveOAuthProblem, type ResolvedMetaProblem } from '../lib/errors';
import {
  openCenteredPopup as defaultOpenPopup,
  parseOAuthMessage,
  resolveTrustedOrigins,
  saveResumeContext,
} from '../lib/oauth';
import type {
  ConnectAssetsResult,
  MetaAssetSelection,
  MetaAssetView,
  MetaAuthorizationAssets,
  MetaAuthorizationPage,
  MetaLoginPurpose,
} from '../types';

/**
 * Máquina de estados do assistente "Conectar com a Meta" (docs/meta-channels.md §7):
 *
 *   intro ──launch──▶ waiting ──meta:authorized──▶ loadingAccounts ──▶ choose ──submit──▶ saving ──▶ result
 *                       │  ▲                                  │ (reconectar / liberar leads: escolha automática)
 *                       │  └── reopen / reviewAccess ◀────────┘
 *                       └── meta:error / falha ao iniciar ──▶ error
 *
 * Retorno do redirecionamento ("Continuar nesta aba"): `resumeAuthorization(id)` ou `resumeError(code)`.
 */
export type ConnectStep = 'intro' | 'waiting' | 'loadingAccounts' | 'choose' | 'saving' | 'result' | 'error';
export type PopupState = 'idle' | 'opening' | 'open' | 'blocked' | 'closed';

export type ConnectFlowState = {
  step: ConnectStep;
  purpose: MetaLoginPurpose;
  reconnectAssetId: string | null;
  popup: PopupState;
  loginUrl: string | null;
  authorization: MetaAuthorizationAssets | null;
  result: ConnectAssetsResult | null;
  problem: ResolvedMetaProblem | null;
  /** Reconexão/leads: a Página-alvo não veio na autorização (o cliente não a marcou na Meta). */
  targetMissing: boolean;
};

type Action =
  | { type: 'reset'; purpose: MetaLoginPurpose; reconnectAssetId: string | null }
  | { type: 'launching'; popup: PopupState }
  | { type: 'loginUrl'; url: string }
  | { type: 'popup'; popup: PopupState }
  | { type: 'loadingAccounts' }
  | { type: 'accounts'; authorization: MetaAuthorizationAssets; targetMissing: boolean }
  | { type: 'saving' }
  | { type: 'result'; result: ConnectAssetsResult }
  | { type: 'problem'; problem: ResolvedMetaProblem; step?: ConnectStep };

export const initialConnectState = (
  purpose: MetaLoginPurpose = 'messaging',
  reconnectAssetId: string | null = null,
): ConnectFlowState => ({
  step: 'intro',
  purpose,
  reconnectAssetId,
  popup: 'idle',
  loginUrl: null,
  authorization: null,
  result: null,
  problem: null,
  targetMissing: false,
});

export const connectReducer = (state: ConnectFlowState, action: Action): ConnectFlowState => {
  switch (action.type) {
    case 'reset':
      return initialConnectState(action.purpose, action.reconnectAssetId);
    case 'launching':
      return { ...state, step: 'waiting', popup: action.popup, problem: null, loginUrl: null };
    case 'loginUrl':
      return { ...state, loginUrl: action.url };
    case 'popup':
      return state.step === 'waiting' ? { ...state, popup: action.popup } : state;
    case 'loadingAccounts':
      return { ...state, step: 'loadingAccounts', popup: 'idle', problem: null };
    case 'accounts':
      return {
        ...state,
        step: 'choose',
        authorization: action.authorization,
        purpose: action.authorization.purpose ?? state.purpose,
        targetMissing: action.targetMissing,
        problem: null,
      };
    case 'saving':
      return { ...state, step: 'saving', problem: null };
    case 'result':
      return { ...state, step: 'result', result: action.result, problem: null };
    case 'problem':
      return { ...state, step: action.step ?? 'error', problem: action.problem, popup: 'idle' };
    default:
      return state;
  }
};

/** Seleção automática para reconectar / liberar leads de uma Página já conectada. */
export const buildTargetSelection = (
  page: MetaAuthorizationPage,
  purpose: MetaLoginPurpose,
  existing: MetaAssetView[],
): MetaAssetSelection => {
  const pageAsset = existing.find((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.pageId === page.pageId);
  const igAsset = existing.find((asset) => asset.kind === 'INSTAGRAM_ACCOUNT' && asset.pageId === page.pageId);
  return {
    pageId: page.pageId,
    messenger: pageAsset ? pageAsset.messagingEnabled : purpose === 'messaging',
    instagram: Boolean(igAsset) && Boolean(page.instagram),
    leads: purpose === 'leads' ? true : Boolean(pageAsset?.leadsEnabled),
  };
};

const isSelectable = (page: MetaAuthorizationPage) =>
  page.canConnect && (page.availability === 'AVAILABLE' || page.availability === 'CONNECTED_HERE');

export type UseMetaConnectFlowOptions = {
  /** Ativos já conectados (para preservar Messenger/Instagram/leads ao reconectar). */
  assets?: MetaAssetView[];
  api?: Pick<MetaApi, 'startOAuth' | 'getAuthorizationAssets' | 'connectAssets'>;
  openPopup?: (url: string) => Window | null;
  /** Navegação para "Continuar nesta aba" (injetável nos testes). */
  redirect?: (url: string) => void;
  /** Quanto esperar, depois do pop-up fechar, por uma mensagem atrasada antes de dizer que foi fechado. */
  closedGraceMs?: number;
  onConnected?: (result: ConnectAssetsResult) => void;
};

const POPUP_POLL_MS = 500;

const writeLoadingPage = (popup: Window) => {
  try {
    popup.document.title = 'Conectando à Meta…';
    popup.document.body.innerHTML =
      '<p style="font:15px system-ui,sans-serif;color:#444;text-align:center;margin-top:40vh">Abrindo a Meta…</p>';
  } catch {
    // pop-up já navegou para outra origem
  }
};

export const useMetaConnectFlow = ({
  assets = [],
  api = defaultApi,
  openPopup = defaultOpenPopup,
  redirect = (url: string) => window.location.assign(url),
  closedGraceMs = 1200,
  onConnected,
}: UseMetaConnectFlowOptions = {}) => {
  const [state, dispatch] = useReducer(connectReducer, undefined, () => initialConnectState());
  const popupRef = useRef<Window | null>(null);
  const trustedRef = useRef<Set<string>>(resolveTrustedOrigins());
  const stateRef = useRef(state);
  stateRef.current = state;
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  // Cada login tem um número; respostas de logins anteriores são ignoradas.
  const attemptRef = useRef(0);

  const closePopup = useCallback(() => {
    try {
      popupRef.current?.close();
    } catch {
      // ignore
    }
    popupRef.current = null;
  }, []);

  const begin = useCallback(
    (purpose: MetaLoginPurpose = 'messaging', reconnectAssetId: string | null = null) => {
      attemptRef.current += 1;
      closePopup();
      dispatch({ type: 'reset', purpose, reconnectAssetId });
    },
    [closePopup],
  );

  const submit = useCallback(
    async (selections: MetaAssetSelection[], authorizationId?: string) => {
      const id = authorizationId ?? stateRef.current.authorization?.authorizationId;
      if (!id || selections.length === 0) return;
      dispatch({ type: 'saving' });
      try {
        const result = await api.connectAssets(id, selections);
        dispatch({ type: 'result', result });
        onConnectedRef.current?.(result);
      } catch (error) {
        dispatch({
          type: 'problem',
          problem: resolveMetaProblem(error, 'Não foi possível conectar as contas'),
          step: stateRef.current.authorization ? 'choose' : 'error',
        });
      }
    },
    [api],
  );

  const loadAccounts = useCallback(
    async (authorizationId: string) => {
      const attempt = attemptRef.current;
      dispatch({ type: 'loadingAccounts' });
      try {
        const authorization = await api.getAuthorizationAssets(authorizationId);
        if (attempt !== attemptRef.current) return;
        const { reconnectAssetId } = stateRef.current;
        if (reconnectAssetId) {
          const target = assetsRef.current.find((asset) => asset.id === reconnectAssetId);
          const page = target ? authorization.pages.find((item) => item.pageId === target.pageId) : undefined;
          if (page && isSelectable(page)) {
            dispatch({ type: 'accounts', authorization, targetMissing: false });
            await submit([buildTargetSelection(page, authorization.purpose ?? stateRef.current.purpose, assetsRef.current)], authorization.authorizationId);
            return;
          }
          dispatch({ type: 'accounts', authorization, targetMissing: true });
          return;
        }
        dispatch({ type: 'accounts', authorization, targetMissing: false });
      } catch (error) {
        if (attempt !== attemptRef.current) return;
        dispatch({ type: 'problem', problem: resolveMetaProblem(error, 'Não foi possível carregar suas contas') });
      }
    },
    [api, submit],
  );

  /** Abre o pop-up no mesmo clique (antes de qualquer `await`, senão o navegador bloqueia) e pede a URL. */
  const launch = useCallback(async () => {
    const { purpose, reconnectAssetId } = stateRef.current;
    attemptRef.current += 1;
    const attempt = attemptRef.current;
    closePopup();
    const popup = openPopup('about:blank');
    popupRef.current = popup;
    if (popup) writeLoadingPage(popup);
    dispatch({ type: 'launching', popup: popup ? 'opening' : 'blocked' });
    try {
      const { url } = await api.startOAuth(purpose, reconnectAssetId);
      if (attempt !== attemptRef.current) return;
      trustedRef.current = resolveTrustedOrigins(url);
      dispatch({ type: 'loginUrl', url });
      if (popup && !popup.closed) {
        try {
          popup.location.replace(url);
        } catch {
          popup.location.href = url;
        }
        dispatch({ type: 'popup', popup: 'open' });
      }
    } catch (error) {
      if (attempt !== attemptRef.current) return;
      closePopup();
      dispatch({ type: 'problem', problem: resolveMetaProblem(error, 'Não foi possível abrir o login da Meta') });
    }
  }, [api, closePopup, openPopup]);

  /** "A janela não abriu? Abrir de novo": agora a URL já existe, então abrimos direto no clique. */
  const reopen = useCallback(() => {
    const { loginUrl } = stateRef.current;
    if (!loginUrl) {
      void launch();
      return;
    }
    closePopup();
    const popup = openPopup(loginUrl);
    popupRef.current = popup;
    dispatch({ type: 'popup', popup: popup ? 'open' : 'blocked' });
  }, [closePopup, launch, openPopup]);

  /** "Continuar nesta aba": redireciona; na volta a página lê `?authorization=` ou `?metaError=`. */
  const continueInTab = useCallback(async () => {
    const { purpose, reconnectAssetId } = stateRef.current;
    let url = stateRef.current.loginUrl;
    closePopup();
    if (!url) {
      try {
        url = (await api.startOAuth(purpose, reconnectAssetId)).url;
      } catch (error) {
        dispatch({ type: 'problem', problem: resolveMetaProblem(error, 'Não foi possível abrir o login da Meta') });
        return;
      }
    }
    saveResumeContext({ purpose, reconnectAssetId });
    redirect(url);
  }, [api, closePopup, redirect]);

  /** "Revisar acesso na Meta": refaz o login com o mesmo propósito. */
  const reviewAccess = useCallback(() => {
    void launch();
  }, [launch]);

  const resumeAuthorization = useCallback(
    (authorizationId: string, purpose: MetaLoginPurpose = 'messaging', reconnectAssetId: string | null = null) => {
      attemptRef.current += 1;
      dispatch({ type: 'reset', purpose, reconnectAssetId });
      void loadAccounts(authorizationId);
    },
    [loadAccounts],
  );

  const resumeError = useCallback((code: string, purpose: MetaLoginPurpose = 'messaging', reconnectAssetId: string | null = null) => {
    dispatch({ type: 'reset', purpose, reconnectAssetId });
    dispatch({ type: 'problem', problem: resolveOAuthProblem(code) });
  }, []);

  // Mensagem da página de retorno (servida pela API). Só aceitamos origem confiável + `source` nosso.
  useEffect(() => {
    if (state.step !== 'waiting') return undefined;
    const attempt = attemptRef.current;
    const handler = (event: MessageEvent) => {
      const message = parseOAuthMessage(event, trustedRef.current, popupRef.current);
      if (!message || attempt !== attemptRef.current) return;
      closePopup();
      if (message.type === 'meta:authorized') {
        void loadAccounts(message.authorizationId);
      } else {
        dispatch({ type: 'problem', problem: resolveOAuthProblem(message.code, message.message) });
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [closePopup, loadAccounts, state.step]);

  // Pop-up fechado sem resposta → oferece abrir de novo (com folga para uma mensagem atrasada).
  useEffect(() => {
    if (state.step !== 'waiting' || (state.popup !== 'open' && state.popup !== 'opening')) return undefined;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const interval = setInterval(() => {
      const popup = popupRef.current;
      if (!popup || !popup.closed || graceTimer) return;
      graceTimer = setTimeout(() => {
        if (stateRef.current.step === 'waiting') dispatch({ type: 'popup', popup: 'closed' });
      }, closedGraceMs);
    }, POPUP_POLL_MS);
    return () => {
      clearInterval(interval);
      if (graceTimer) clearTimeout(graceTimer);
    };
  }, [closedGraceMs, state.popup, state.step]);

  useEffect(() => () => closePopup(), [closePopup]);

  return {
    state,
    begin,
    launch,
    reopen,
    continueInTab,
    reviewAccess,
    submit,
    resumeAuthorization,
    resumeError,
    cancel: closePopup,
  };
};

export type MetaConnectFlow = ReturnType<typeof useMetaConnectFlow>;

export default useMetaConnectFlow;

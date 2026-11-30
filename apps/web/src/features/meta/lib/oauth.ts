import { API_BASE_URL } from '@/lib/api.js';

import type { MetaLoginPurpose, MetaOAuthMessage } from '../types';

export const META_MESSAGE_SOURCE = 'leadengine-meta';
export const POPUP_NAME = 'leadengine-meta-login';
export const POPUP_WIDTH = 600;
export const POPUP_HEIGHT = 720;

const originOf = (value: string | null | undefined, base?: string): string | null => {
  if (!value) return null;
  try {
    return new URL(value, base).origin;
  } catch {
    return null;
  }
};

/**
 * Origens de onde aceitamos a mensagem do pop-up. A página de retorno é servida pela API:
 *  - a origem da API usada por `lib/api.js` (absoluta, ou a própria origem do web quando passa pelo proxy);
 *  - a origem do `redirect_uri` que a própria API pôs na URL do login (cobre o caso do proxy, em que o web
 *    não conhece a URL pública da API).
 * Nunca aceitamos `*`.
 */
export const resolveTrustedOrigins = (loginUrl?: string | null, apiBaseUrl: string = API_BASE_URL): Set<string> => {
  const origins = new Set<string>();
  const here = typeof window !== 'undefined' ? window.location.origin : undefined;
  const apiOrigin = apiBaseUrl ? originOf(apiBaseUrl, here) : here ?? null;
  if (apiOrigin) origins.add(apiOrigin);
  if (loginUrl) {
    try {
      const redirect = new URL(loginUrl).searchParams.get('redirect_uri');
      const redirectOrigin = originOf(redirect);
      if (redirectOrigin && /^https?:/.test(redirectOrigin)) origins.add(redirectOrigin);
    } catch {
      // URL de login inválida: fica só a origem da API.
    }
  }
  return origins;
};

const isPurpose = (value: unknown): value is MetaLoginPurpose => value === 'messaging' || value === 'leads';

/**
 * Valida e normaliza a mensagem do pop-up. Devolve `null` para qualquer coisa que não seja nossa: origem fora da
 * lista, `source` diferente, janela de origem diferente do pop-up aberto ou formato inesperado.
 */
export const parseOAuthMessage = (
  event: Pick<MessageEvent, 'origin' | 'data' | 'source'>,
  trustedOrigins: Set<string>,
  expectedSource?: Window | null,
): MetaOAuthMessage | null => {
  if (!trustedOrigins.has(event.origin)) return null;
  if (expectedSource && event.source && event.source !== expectedSource) return null;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== 'object' || data.source !== META_MESSAGE_SOURCE) return null;
  if (data.type === 'meta:authorized' && typeof data.authorizationId === 'string' && data.authorizationId) {
    return {
      source: META_MESSAGE_SOURCE,
      type: 'meta:authorized',
      authorizationId: data.authorizationId,
      purpose: isPurpose(data.purpose) ? data.purpose : 'messaging',
    };
  }
  if (data.type === 'meta:error') {
    return {
      source: META_MESSAGE_SOURCE,
      type: 'meta:error',
      code: typeof data.code === 'string' && data.code ? data.code : 'unknown',
      message: typeof data.message === 'string' ? data.message : undefined,
    };
  }
  return null;
};

/** Abre (ou reaproveita) o pop-up centralizado. Devolve `null` quando o navegador bloqueou. */
export const openCenteredPopup = (url: string, win: Window = window): Window | null => {
  const outerLeft = win.screenX ?? 0;
  const outerTop = win.screenY ?? 0;
  const outerWidth = win.outerWidth || win.innerWidth || POPUP_WIDTH;
  const outerHeight = win.outerHeight || win.innerHeight || POPUP_HEIGHT;
  const left = Math.max(0, Math.round(outerLeft + (outerWidth - POPUP_WIDTH) / 2));
  const top = Math.max(0, Math.round(outerTop + (outerHeight - POPUP_HEIGHT) / 2));
  const features = `popup=yes,width=${POPUP_WIDTH},height=${POPUP_HEIGHT},left=${left},top=${top},resizable=yes,scrollbars=yes`;
  try {
    const popup = win.open(url, POPUP_NAME, features);
    if (!popup || popup.closed) return null;
    return popup;
  } catch {
    return null;
  }
};

/** Contexto guardado antes de "Continuar nesta aba", para retomar o assistente na volta. */
const RESUME_KEY = 'leadengine:meta-connect';

export type ConnectResumeContext = {
  purpose: MetaLoginPurpose;
  reconnectAssetId: string | null;
  savedAt: number;
};

export const saveResumeContext = (context: Omit<ConnectResumeContext, 'savedAt'>) => {
  try {
    window.sessionStorage.setItem(RESUME_KEY, JSON.stringify({ ...context, savedAt: Date.now() }));
  } catch {
    // Sem sessionStorage: na volta usamos o propósito informado pela API.
  }
};

export const takeResumeContext = (maxAgeMs = 30 * 60 * 1000): ConnectResumeContext | null => {
  try {
    const raw = window.sessionStorage.getItem(RESUME_KEY);
    window.sessionStorage.removeItem(RESUME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ConnectResumeContext;
    if (!parsed || Date.now() - parsed.savedAt > maxAgeMs || !isPurpose(parsed.purpose)) return null;
    return parsed;
  } catch {
    return null;
  }
};

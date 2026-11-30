import { createHmac } from 'node:crypto';

import { requireMetaConfig, type MetaConfig } from '../../../config/meta';
import { MetaGraphError, type MetaGraphErrorBody } from './errors';

/**
 * Cliente mínimo da Graph API. Toda chamada com token leva `appsecret_proof` (HMAC-SHA256 do token com o segredo do
 * app), então um token vazado não serve sem o segredo. Tokens nunca vão para log nem para mensagens de erro.
 *
 * Testes injetam `fetchImpl`.
 */

export type GraphFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type GraphRequestOptions = {
  method?: 'GET' | 'POST' | 'DELETE';
  accessToken?: string | null;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: Record<string, unknown> | null;
  /** Contexto curto para a mensagem de erro ("subscribed_apps"). */
  context?: string;
  timeoutMs?: number;
};

export type MetaGraphClient = {
  config: MetaConfig;
  request: <T = unknown>(path: string, options?: GraphRequestOptions) => Promise<T>;
  /** Segue `paging.next` até `maxPages`. */
  paginate: <T = unknown>(path: string, options?: GraphRequestOptions & { maxPages?: number }) => Promise<T[]>;
  /** URL absoluta da Graph (para links e para o diálogo de login). */
  graphUrl: (path: string) => string;
};

export const appSecretProof = (accessToken: string, appSecret: string) =>
  createHmac('sha256', appSecret).update(accessToken).digest('hex');

const DEFAULT_TIMEOUT_MS = 15_000;

export const createMetaGraphClient = (
  { config = requireMetaConfig(), fetchImpl = globalThis.fetch as GraphFetch }: { config?: MetaConfig; fetchImpl?: GraphFetch } = {}
): MetaGraphClient => {
  const base = `https://graph.facebook.com/${config.graphVersion}`;
  const graphUrl = (path: string) => (path.startsWith('http') ? path : `${base}/${path.replace(/^\/+/, '')}`);

  const execute = async <T>(url: URL, options: GraphRequestOptions): Promise<T> => {
    const method = options.method ?? 'GET';
    if (options.accessToken) {
      url.searchParams.set('access_token', options.accessToken);
      url.searchParams.set('appsecret_proof', appSecretProof(options.accessToken, config.appSecret));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let response: Response;
    try {
      const init: RequestInit = { method, signal: controller.signal };
      if (options.body) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(options.body);
      }
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      // Falha de rede/timeout: erro transitório sem código da Meta.
      throw new MetaGraphError(0, { message: error instanceof Error ? error.message : 'falha de rede', code: 2 }, options.context);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok || (parsed && typeof parsed === 'object' && 'error' in (parsed as Record<string, unknown>))) {
      const errorBody = (parsed as { error?: MetaGraphErrorBody } | null)?.error ?? null;
      throw new MetaGraphError(response.status, errorBody, options.context);
    }
    return parsed as T;
  };

  const request = async <T>(path: string, options: GraphRequestOptions = {}): Promise<T> => {
    const url = new URL(graphUrl(path));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    return execute<T>(url, options);
  };

  const paginate = async <T>(path: string, options: GraphRequestOptions & { maxPages?: number } = {}): Promise<T[]> => {
    const items: T[] = [];
    let page = await request<{ data?: T[]; paging?: { next?: string } }>(path, options);
    let pages = 1;
    for (;;) {
      items.push(...(page.data ?? []));
      const next = page.paging?.next;
      if (!next || pages >= (options.maxPages ?? 20)) break;
      // `next` já traz access_token; reaplicamos o proof sobre o mesmo token.
      const nextUrl = new URL(next);
      nextUrl.searchParams.delete('access_token');
      nextUrl.searchParams.delete('appsecret_proof');
      page = await execute(nextUrl, { ...options, method: 'GET', body: null });
      pages += 1;
    }
    return items;
  };

  return { config, request, paginate, graphUrl };
};

import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '@/lib/api.js';

import type {
  BackfillPreview,
  BackfillStart,
  ConnectAssetsResult,
  ListenResult,
  MappingSuggestion,
  MetaAssetSelection,
  MetaAssetView,
  MetaAuthorizationAssets,
  MetaLeadFormView,
  MetaLeadIntake,
  MetaLoginPurpose,
  MetaStatus,
  OAuthStartResult,
  TestLeadProgress,
  TestLeadStart,
  UpdateLeadFormInput,
} from './types';

/** Cliente tipado das rotas `/api/integrations/meta` (docs/meta-channels.md §5). */
export const META_API_BASE = '/api/integrations/meta';

const enc = encodeURIComponent;

/** Toda resposta vem como `{ success: true, data }`; erros já viram exceção em `lib/api.js`. */
const unwrap = <T>(payload: unknown): T => {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    return (payload as { data: T }).data;
  }
  return payload as T;
};

const get = async <T>(path: string) => unwrap<T>(await apiGet(`${META_API_BASE}${path}`));
const post = async <T>(path: string, body: unknown = {}) => unwrap<T>(await apiPost(`${META_API_BASE}${path}`, body));
const patch = async <T>(path: string, body: unknown) => unwrap<T>(await apiPatch(`${META_API_BASE}${path}`, body));
const put = async <T>(path: string, body: unknown) => unwrap<T>(await apiPut(`${META_API_BASE}${path}`, body));
const del = async <T>(path: string) => unwrap<T>(await apiDelete(`${META_API_BASE}${path}`));

const normalizeStatus = (status: Partial<MetaStatus> | null | undefined): MetaStatus => {
  const assets = Array.isArray(status?.assets) ? status.assets : [];
  return {
    configured: Boolean(status?.configured),
    leadsLoginAvailable: Boolean(status?.leadsLoginAvailable),
    humanAgentEnabled: Boolean(status?.humanAgentEnabled),
    assets,
    attention:
      typeof status?.attention === 'number' ? status.attention : assets.filter((asset) => asset.status !== 'ACTIVE').length,
  };
};

export const metaApi = {
  // §5.1 Conexão
  getStatus: async () => normalizeStatus(await get<Partial<MetaStatus>>('/status')),
  startOAuth: (purpose: MetaLoginPurpose, reconnectAssetId?: string | null) =>
    post<OAuthStartResult>('/oauth/start', reconnectAssetId ? { purpose, reconnectAssetId } : { purpose }),
  getAuthorizationAssets: async (authorizationId: string) => {
    const data = await get<MetaAuthorizationAssets>(`/authorizations/${enc(authorizationId)}/assets`);
    return {
      ...data,
      grantedScopes: data?.grantedScopes ?? [],
      missingScopes: data?.missingScopes ?? [],
      pages: Array.isArray(data?.pages) ? data.pages : [],
    } satisfies MetaAuthorizationAssets;
  },
  connectAssets: (authorizationId: string, selections: MetaAssetSelection[]) =>
    post<ConnectAssetsResult>('/assets', { authorizationId, selections }),
  updateAsset: (assetId: string, input: { messagingEnabled?: boolean; leadsEnabled?: boolean; queueId?: string | null }) =>
    patch<MetaAssetView>(`/assets/${enc(assetId)}`, input),
  checkAsset: (assetId: string) => post<MetaAssetView>(`/assets/${enc(assetId)}/check`),
  deleteAsset: (assetId: string) => del<unknown>(`/assets/${enc(assetId)}`),
  listen: (assetId: string, since: string) =>
    get<ListenResult>(`/assets/${enc(assetId)}/listen?since=${enc(since)}`),

  // §5.2 Lead Ads
  listForms: async (assetId: string, { refresh = false } = {}) => {
    const data = await get<MetaLeadFormView[] | { forms: MetaLeadFormView[] }>(
      `/assets/${enc(assetId)}/forms${refresh ? '?refresh=1' : ''}`,
    );
    if (Array.isArray(data)) return data;
    return Array.isArray(data?.forms) ? data.forms : [];
  },
  getMappingSuggestion: (formId: string) => get<MappingSuggestion>(`/forms/${enc(formId)}/mapping-suggestion`),
  updateForm: (formId: string, input: UpdateLeadFormInput) => put<MetaLeadFormView>(`/forms/${enc(formId)}`, input),
  getBackfillPreview: (formId: string) => get<BackfillPreview>(`/forms/${enc(formId)}/backfill-preview`),
  startBackfill: (formId: string) => post<BackfillStart>(`/forms/${enc(formId)}/backfill`),
  sendTestLead: (formId: string) => post<TestLeadStart>(`/forms/${enc(formId)}/test-lead`),
  getTestLead: (formId: string, leadgenId: string) =>
    get<TestLeadProgress>(`/forms/${enc(formId)}/test-lead/${enc(leadgenId)}`),
  listIntakes: async (formId: string, limit = 20) => {
    const data = await get<MetaLeadIntake[] | { items: MetaLeadIntake[]; intakes?: MetaLeadIntake[] }>(
      `/forms/${enc(formId)}/intakes?limit=${limit}`,
    );
    if (Array.isArray(data)) return data;
    return data?.items ?? data?.intakes ?? [];
  },
};

export type MetaApi = typeof metaApi;

export const metaQueryKeys = {
  all: ['meta'] as const,
  status: () => ['meta', 'status'] as const,
  authorization: (id: string) => ['meta', 'authorization', id] as const,
  forms: (assetId: string) => ['meta', 'forms', assetId] as const,
  allForms: () => ['meta', 'forms'] as const,
  mapping: (formId: string) => ['meta', 'form', formId, 'mapping'] as const,
  backfill: (formId: string) => ['meta', 'form', formId, 'backfill'] as const,
  intakes: (formId: string) => ['meta', 'form', formId, 'intakes'] as const,
};

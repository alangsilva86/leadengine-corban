import { apiGet, apiPost, apiPut } from '@/lib/api.js';

const BASE = '/api/integrations/voximplant';

function withQuery(path, values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return `${BASE}${path}?${params}`;
}

export const readConnection = (signal) => apiGet(`${BASE}/connection`, { signal });
export const saveConnection = (credentials) => apiPut(`${BASE}/connection`, credentials);
export const readCampaigns = (query, signal) => apiGet(withQuery('/campaigns', query), { signal });
export const campaignAction = ({ family, id, ...body }) => apiPost(`${BASE}/campaigns/${family}/${id}/action`, body);
export const readCalls = (query, signal) => apiGet(withQuery('/calls', query), { signal });
export const readAccount = (query, signal) => apiGet(withQuery('/account', query), { signal });
export const readStats = (query, signal) => apiGet(withQuery('/stats', query), { signal });
export const startSync = () => apiPost(`${BASE}/sync`, {});
export const readResources = (query, signal) => apiGet(withQuery('/resources', query), { signal });
export const readVoices = ({ revision }, signal) => apiGet(withQuery('/voices', { revision }), { signal });
export const readScenario = ({ id, revision }, signal) => apiGet(withQuery(`/scenarios/${id}`, { revision }), { signal });
export const saveScenarioDraft = ({ id, ...body }) => apiPut(`${BASE}/scenarios/${id}/draft`, body);
export const publishScenario = ({ id, ...body }) => apiPost(`${BASE}/scenarios/${id}/publish`, body);
export const revertScenarioDraft = ({ id, ...body }) => apiPost(`${BASE}/scenarios/${id}/revert`, body);
export const applyScenarioSuggestions = ({ id, ...body }) => apiPost(`${BASE}/scenarios/${id}/suggestions`, body);
export const duplicateScenario = ({ id, ...body }) => apiPost(`${BASE}/scenarios/${id}/duplicate`, body);
export const previewAudience = (body, signal) => apiPost(`${BASE}/audience/preview`, body, { signal });
export const createCampaign = (body) => apiPost(`${BASE}/campaigns`, body);

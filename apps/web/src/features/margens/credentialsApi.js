import { apiDelete, apiGet, apiPost } from '@/lib/api.js';

/**
 * Credenciais da integração com o Margens (só ADMIN). Respostas seguem `{ success, data }`.
 *   GET    /api/integrations/margens/credentials        { items }
 *   POST   /api/integrations/margens/credentials        credencial + `secret` (única vez em que o segredo sai do servidor)
 *   DELETE /api/integrations/margens/credentials/:id    revoga (idempotente)
 */

const BASE = '/api/integrations/margens/credentials';

const unwrap = (payload) => {
  if (payload && typeof payload === 'object' && 'data' in payload && payload.data !== undefined) {
    return payload.data;
  }
  return payload ?? null;
};

export const listMargensCredentials = async () => {
  const data = unwrap(await apiGet(BASE));
  const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  return items.filter((item) => item && typeof item === 'object' && item.id);
};

export const createMargensCredential = async ({ label }) => unwrap(await apiPost(BASE, { label }));

export const revokeMargensCredential = async (credentialId) =>
  unwrap(await apiDelete(`${BASE}/${encodeURIComponent(String(credentialId))}`));

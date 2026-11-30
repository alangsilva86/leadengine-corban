import { apiDelete, apiGet, apiPatch, apiPost } from '@/lib/api.js';

/**
 * Simulação de crédito consignado. Respostas seguem `{ success, data }`.
 *   POST   /api/contacts/:contactId/vinculos/:vinculoId/simulations   cria (201) — 422 se a parcela passa da margem
 *   GET    /api/contacts/:contactId/simulations?vinculoId=             histórico, da mais nova para a mais antiga
 *   GET    /api/credit-simulations/rate-tables                        tabelas de taxa (ADMIN vê as desativadas)
 *   POST   /api/credit-simulations/rate-tables                        só ADMIN
 *   PATCH  /api/credit-simulations/rate-tables/:id                    só ADMIN
 *   DELETE /api/credit-simulations/rate-tables/:id                    só ADMIN
 */

const RATE_TABLES = '/api/credit-simulations/rate-tables';

const unwrap = (payload) => {
  if (payload && typeof payload === 'object' && 'data' in payload && payload.data !== undefined) {
    return payload.data;
  }
  return payload ?? null;
};

const encode = (value) => encodeURIComponent(String(value));

const itemsOf = (data) => (Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []).filter((item) => item && typeof item === 'object' && item.id);

export const createSimulation = async ({ contactId, vinculoId, ...body }) =>
  unwrap(await apiPost(`/api/contacts/${encode(contactId)}/vinculos/${encode(vinculoId)}/simulations`, body));

export const getFatorcardOptions = async ({ contactId, vinculoId }) =>
  unwrap(await apiGet(`/api/contacts/${encode(contactId)}/vinculos/${encode(vinculoId)}/simulations/fatorcard-options`));

export const getFatorcardPotential = async ({ termMonths, table }) => {
  const query = new URLSearchParams({ termMonths: String(termMonths), table });
  return unwrap(await apiGet(`/api/credit-simulations/fatorcard/potential?${query}`));
};

export const listSimulations = async ({ contactId, vinculoId = null }) =>
  itemsOf(unwrap(await apiGet(`/api/contacts/${encode(contactId)}/simulations${vinculoId ? `?vinculoId=${encode(vinculoId)}` : ''}`)));

export const listRateTables = async () => itemsOf(unwrap(await apiGet(RATE_TABLES)));

export const createRateTable = async (body) => unwrap(await apiPost(RATE_TABLES, body));

export const updateRateTable = async (id, body) => unwrap(await apiPatch(`${RATE_TABLES}/${encode(id)}`, body));

export const deleteRateTable = async (id) => {
  await apiDelete(`${RATE_TABLES}/${encode(id)}`);
};

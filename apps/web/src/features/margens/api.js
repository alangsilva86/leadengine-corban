import { apiGet, apiPost } from '@/lib/api.js';

/**
 * Vínculos e margens do contato (integração Margens). Respostas seguem `{ success, data }`.
 *   GET  /api/contacts/:contactId/vinculos
 *   POST /api/contacts/:contactId/vinculos/:vinculoId/refresh-request   202 { requestedAt } · 409 se já pedido em 24 h
 */

const unwrap = (payload) => {
  if (payload && typeof payload === 'object' && 'data' in payload && payload.data !== undefined) {
    return payload.data;
  }
  return payload ?? null;
};

const encode = (value) => encodeURIComponent(String(value));

const EMPTY = Object.freeze({ contactId: null, contact: { isBlocked: false, deceasedAt: null, suppressions: [] }, suppressed: false, items: [] });

/** Garante a forma mínima que a tela usa, mesmo se a API mandar campos a menos. */
export const normalizeVinculos = (payload) => {
  const data = unwrap(payload);
  if (!data || typeof data !== 'object') return EMPTY;
  const contact = data.contact && typeof data.contact === 'object' ? data.contact : {};
  return {
    contactId: data.contactId ?? null,
    contact: {
      isBlocked: Boolean(contact.isBlocked),
      deceasedAt: typeof contact.deceasedAt === 'string' ? contact.deceasedAt : null,
      suppressions: Array.isArray(contact.suppressions) ? contact.suppressions : [],
    },
    suppressed: Boolean(data.suppressed),
    items: (Array.isArray(data.items) ? data.items : []).filter((item) => item && typeof item === 'object' && item.id),
  };
};

export const fetchContactVinculos = async (contactId) => normalizeVinculos(await apiGet(`/api/contacts/${encode(contactId)}/vinculos`));

/** Pede uma leitura nova da margem. Devolve `{ requestedAt }` (ISO) — quando a API não informa, a hora local do pedido. */
export const requestMarginRefresh = async ({ contactId, vinculoId }) => {
  const data = unwrap(await apiPost(`/api/contacts/${encode(contactId)}/vinculos/${encode(vinculoId)}/refresh-request`, {}));
  const requestedAt = typeof data?.requestedAt === 'string' ? data.requestedAt : new Date().toISOString();
  return { requestedAt };
};

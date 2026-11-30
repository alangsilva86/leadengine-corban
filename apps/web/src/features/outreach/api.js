import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '@/lib/api.js';

/**
 * Endpoints da Proteção do WhatsApp (outreach). Respostas seguem `{ success, data }`; quando vier sem
 * envelope, usamos o corpo direto. Os erros chegam como `error.payload.error = { code, message, details }`.
 */

const unwrap = (payload) => {
  if (payload && typeof payload === 'object' && 'data' in payload && payload.data !== undefined) {
    return payload.data;
  }
  return payload ?? null;
};

const pickString = (...values) => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
};

const pickArray = (value, keys) => {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
};

const encode = (value) => encodeURIComponent(String(value));

/* Configurações (ADMIN para salvar) ------------------------------------------------------------- */

export const fetchOutreachSettings = async () => unwrap(await apiGet('/api/outreach/settings'));

export const saveOutreachSettings = async (settings) => unwrap(await apiPut('/api/outreach/settings', settings));

/* Saúde do número ------------------------------------------------------------------------------- */

export const fetchInstanceHealth = async (instanceId) =>
  unwrap(await apiGet(`/api/outreach/instances/${encode(instanceId)}/health`));

/* Primeira mensagem ----------------------------------------------------------------------------- */

/** Normaliza o retorno da prévia: texto renderizado, nome da empresa (quando vier) e o resultado da checagem. */
export const parseFirstMessagePreview = (payload) => {
  const data = unwrap(payload);
  if (typeof data === 'string') {
    return { text: data, companyName: null, compliance: null };
  }
  const source = data && typeof data === 'object' ? data : {};
  const text = pickString(source.text, source.message, source.rendered, source.preview, source.body, source.content);
  const companyName = pickString(
    source.companyName,
    source.identity?.companyName,
    source.variables?.empresa,
    source.values?.empresa,
    source.placeholders?.empresa,
  );
  const compliance = source.compliance ?? source.check ?? source.checks ?? null;
  return { text, companyName, compliance: compliance && typeof compliance === 'object' ? compliance : null };
};

export const fetchFirstMessagePreview = async ({ contactId, instanceId, motivo } = {}) => {
  const params = new URLSearchParams();
  if (contactId) params.set('contactId', contactId);
  if (instanceId) params.set('instanceId', instanceId);
  if (typeof motivo === 'string' && motivo.trim()) params.set('motivo', motivo.trim());
  const query = params.toString();
  return parseFirstMessagePreview(await apiGet(`/api/outreach/first-message-preview${query ? `?${query}` : ''}`));
};

/* Consentimento e dados do contato -------------------------------------------------------------- */

/**
 * Registros de consentimento do contato + dados do INSS que a API devolve junto
 * (`{ items, isInssBeneficiary, inssBenefitGrantedAt, … }`).
 */
export const fetchContactConsentState = async (contactId) => {
  const data = unwrap(await apiGet(`/api/contacts/${encode(contactId)}/consents`));
  return {
    items: pickArray(data, ['items', 'consents', 'records']),
    isInssBeneficiary: typeof data?.isInssBeneficiary === 'boolean' ? data.isInssBeneficiary : null,
    inssBenefitGrantedAt: typeof data?.inssBenefitGrantedAt === 'string' ? data.inssBenefitGrantedAt : null,
    // A empresa ligou a abordagem por legítimo interesse dos leads do Margens.
    legitimateInterestEnabled: data?.legitimateInterestEnabled === true,
  };
};

export const fetchContactConsents = async (contactId) => (await fetchContactConsentState(contactId)).items;

export const createContactConsent = async (contactId, consent) =>
  unwrap(await apiPost(`/api/contacts/${encode(contactId)}/consents`, consent));

export const updateContactInss = async (contactId, { isInssBeneficiary, inssBenefitGrantedAt }) =>
  unwrap(await apiPatch(`/api/contacts/${encode(contactId)}`, { isInssBeneficiary, inssBenefitGrantedAt }));

/* Lista de não contato (suppression) ------------------------------------------------------------ */

/** `{ suppressed, entries }` para um telefone (E.164). */
export const checkSuppression = async (phone) => {
  const data = unwrap(await apiGet(`/api/outreach/suppressions?phone=${encode(phone)}`));
  const entries = pickArray(data, ['entries', 'items', 'suppressions', 'matches']);
  const suppressed = typeof data?.suppressed === 'boolean' ? data.suppressed : entries.length > 0;
  return { suppressed, entries };
};

export const addSuppression = async ({ phone, reason, source }) =>
  unwrap(await apiPost('/api/outreach/suppressions', { phone, reason, source }));

export const removeSuppression = async (id) => unwrap(await apiDelete(`/api/outreach/suppressions/${encode(id)}`));

const IMPORT_BATCH_SIZE = 5000;

const toCount = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * Importa telefones em lotes (listas do Não Me Perturbe podem ser grandes) e soma os resultados.
 * `onProgress(done, total)` é chamado depois de cada lote.
 */
export const importSuppressions = async ({ phones, reason, source, onProgress } = {}) => {
  const list = Array.isArray(phones) ? phones : [];
  const totals = { imported: 0, duplicates: 0, invalid: 0 };
  for (let start = 0; start < list.length; start += IMPORT_BATCH_SIZE) {
    const batch = list.slice(start, start + IMPORT_BATCH_SIZE);
    const result = unwrap(await apiPost('/api/outreach/suppressions/import', { phones: batch, reason, source })) ?? {};
    totals.imported += toCount(result.imported);
    totals.duplicates += toCount(result.duplicates);
    totals.invalid += toCount(result.invalid);
    onProgress?.(Math.min(list.length, start + batch.length), list.length);
  }
  return totals;
};

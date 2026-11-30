import { createMetaGraphClient, type MetaGraphClient } from '../graph-client';

/**
 * Chamadas da Graph usadas pelo Lead Ads. Isoladas aqui para os testes trocarem o cliente (`setLeadsGraphClientFactory`).
 */

export const LEADGEN_FORM_FIELDS = 'id,name,status,locale,leads_count,created_time,questions{key,label,type,options}';

export const LEAD_FIELDS =
  'id,created_time,field_data,ad_id,ad_name,adset_id,campaign_id,campaign_name,form_id,platform,is_organic,custom_disclaimer_responses';

export type GraphLeadgenForm = {
  id: string;
  name?: string;
  status?: string;
  locale?: string;
  leads_count?: number;
  created_time?: string;
  questions?: Array<{ key?: string; label?: string; type?: string; options?: Array<{ key?: string; value?: string }> }>;
};

export type GraphLead = {
  id: string;
  created_time?: string;
  field_data?: Array<{ name?: string; values?: unknown[] }>;
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
  platform?: string;
  is_organic?: boolean;
  custom_disclaimer_responses?: Array<{ checkbox_key?: string; is_checked?: boolean | string }>;
};

let factory: () => MetaGraphClient = () => createMetaGraphClient();

export const leadsGraphClient = (): MetaGraphClient => factory();

/** Só para testes. */
export const setLeadsGraphClientFactory = (next: (() => MetaGraphClient) | null) => {
  factory = next ?? (() => createMetaGraphClient());
};

/** "2026-11-30T12:00:00+0000" (formato da Graph) → Date. */
export const parseGraphTime = (value: string | number | null | undefined): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return new Date(value < 1e12 ? value * 1000 : value);
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date : null;
};

export const fetchLeadgenForms = (client: MetaGraphClient, accessToken: string, pageId: string) =>
  client.paginate<GraphLeadgenForm>(`${pageId}/leadgen_forms`, {
    accessToken,
    query: { fields: LEADGEN_FORM_FIELDS, limit: 100 },
    context: 'leadgen_forms',
    maxPages: 10,
  });

export const fetchLead = (client: MetaGraphClient, accessToken: string, leadgenId: string) =>
  client.request<GraphLead>(leadgenId, { accessToken, query: { fields: LEAD_FIELDS }, context: 'leadgen' });

/** Leads de um formulário criados depois de `since` (filtro `time_created`, em segundos). */
export const fetchFormLeads = (
  client: MetaGraphClient,
  accessToken: string,
  formId: string,
  since: Date,
  { fields = LEAD_FIELDS, pageSize = 100, maxPages = 100 }: { fields?: string; pageSize?: number; maxPages?: number } = {}
) =>
  client.paginate<GraphLead>(`${formId}/leads`, {
    accessToken,
    query: {
      fields,
      limit: pageSize,
      filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) }]),
    },
    context: 'leads',
    maxPages,
  });

import { vi } from 'vitest';

import type { MetaGraphClient } from '../../graph-client';
import type { GraphLead, GraphLeadgenForm } from '../graph';
import type { FakeDb } from './fake-prisma';

/** Graph da Meta de mentira: leads por id, formulários da Página, leads por formulário e falhas programadas. */
export const createFakeGraph = () => {
  const leads = new Map<string, GraphLead>();
  const formLeads = new Map<string, GraphLead[]>();
  const failures = new Map<string, Error>();
  let forms: GraphLeadgenForm[] = [];
  let testLeadSeq = 0;
  const posted: Array<{ path: string; body: unknown }> = [];

  const takeFailure = (path: string) => {
    const failure = failures.get(path);
    if (failure) {
      failures.delete(path);
      throw failure;
    }
  };

  const request = vi.fn(async (path: string, options: { method?: string; body?: unknown } = {}) => {
    takeFailure(path);
    if (path.endsWith('/test_leads') && options.method === 'POST') {
      posted.push({ path, body: options.body });
      testLeadSeq += 1;
      return { id: `test-lead-${testLeadSeq}` };
    }
    if (options.method === 'DELETE') return { success: true };
    const lead = leads.get(path);
    if (!lead) throw new Error(`lead ${path} não existe no fake`);
    return lead;
  });

  const paginate = vi.fn(async (path: string) => {
    takeFailure(path);
    if (path.endsWith('/leadgen_forms')) return forms;
    if (path.endsWith('/test_leads')) return [];
    if (path.endsWith('/leads')) return formLeads.get(path.slice(0, -'/leads'.length)) ?? [];
    return [];
  });

  const client = {
    config: { appId: 'app', appSecret: 'secret', graphVersion: 'v27.0' },
    request,
    paginate,
    graphUrl: (path: string) => `https://graph.facebook.com/v27.0/${path}`,
  } as unknown as MetaGraphClient;

  return {
    client,
    request,
    paginate,
    posted,
    addLead: (lead: GraphLead) => leads.set(lead.id, lead),
    setForms: (next: GraphLeadgenForm[]) => {
      forms = next;
    },
    setFormLeads: (formId: string, list: GraphLead[]) => formLeads.set(formId, list),
    failOnce: (path: string, error: Error) => failures.set(path, error),
  };
};

export const NOW = new Date('2026-11-30T12:00:00.000Z');

export const QUESTIONS = [
  { key: 'full_name', label: 'Nome completo', type: 'FULL_NAME' },
  { key: 'phone_number', label: 'Telefone', type: 'PHONE' },
  { key: 'email', label: 'E-mail', type: 'EMAIL' },
  { key: 'cpf', label: 'Qual é o seu CPF?', type: 'CUSTOM' },
  { key: 'nb', label: 'Número do benefício (NB)', type: 'CUSTOM' },
  { key: 'data_nasc', label: 'Data de nascimento', type: 'CUSTOM' },
];

export const MAPPING = {
  full_name: { target: 'contact.fullName', origin: 'auto' },
  phone_number: { target: 'contact.phone', origin: 'auto' },
  email: { target: 'contact.email', origin: 'auto' },
  cpf: { target: 'contact.document', origin: 'suggested' },
  nb: { target: 'custom.benefitNumber', origin: 'suggested' },
  data_nasc: { target: 'contact.birthDate', origin: 'suggested' },
};

/** CPFs válidos (gerados para teste, dígitos verificadores corretos). */
export const CPF_A = '52998224725';
export const CPF_B = '11144477735';

export const seedPage = (db: FakeDb, { tenantId = 't1', assetId = 'asset-1', pageId = 'page-1', queueId = null as string | null } = {}) => {
  db.metaAssets.push({
    id: assetId,
    tenantId,
    kind: 'FACEBOOK_PAGE',
    externalId: pageId,
    pageId,
    name: 'Página Teste',
    tokenCiphertext: 'sealed',
    status: 'ACTIVE',
    statusCode: null,
    queueId,
    leadsEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  });
};

export const seedForm = (
  db: FakeDb,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => {
  const form = {
    id: `form-row-${db.metaLeadForms.length + 1}`,
    tenantId: 't1',
    assetId: 'asset-1',
    pageId: 'page-1',
    formId: 'form-1',
    name: 'Consignado INSS',
    status: 'ACTIVE',
    locale: 'pt_BR',
    questions: QUESTIONS,
    enabled: true,
    fieldMapping: MAPPING,
    queueId: null,
    ownerStrategy: 'UNASSIGNED',
    ownerId: null,
    tags: ['inss'],
    recordConsent: true,
    leadsCount: 0,
    lastLeadAt: null,
    backfilledAt: null,
    lastSyncedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
  db.metaLeadForms.push(form);
  return form;
};

export const graphLead = (id: string, answers: Record<string, string>, extra: Partial<GraphLead> = {}): GraphLead => ({
  id,
  created_time: '2026-11-30T11:00:00+0000',
  form_id: 'form-1',
  ad_id: 'ad-1',
  ad_name: 'Anúncio INSS',
  adset_id: 'adset-1',
  campaign_id: 'camp-1',
  campaign_name: 'Campanha Novembro',
  platform: 'fb',
  is_organic: false,
  field_data: Object.entries(answers).map(([name, value]) => ({ name, values: [value] })),
  custom_disclaimer_responses: [{ checkbox_key: 'aceito_contato', is_checked: true }],
  ...extra,
});

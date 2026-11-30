import type { MetaAssetView, MetaAuthorizationAssets, MetaAuthorizationPage, MetaLeadFormView, MetaStatus } from '../types';

export const buildAsset = (overrides: Partial<MetaAssetView> = {}): MetaAssetView => ({
  id: 'asset-page-1',
  kind: 'FACEBOOK_PAGE',
  externalId: '1001',
  pageId: '1001',
  name: 'Corban Consignado',
  username: null,
  pictureUrl: null,
  messagingEnabled: true,
  leadsEnabled: false,
  queueId: null,
  status: 'ACTIVE',
  issue: null,
  lastEventAt: null,
  lastCheckedAt: null,
  connectedAt: '2026-11-01T10:00:00.000Z',
  connectedBy: { id: 'u1', name: 'Alan' },
  grantedScopes: ['pages_messaging'],
  ...overrides,
});

export const buildStatus = (overrides: Partial<MetaStatus> = {}): MetaStatus => ({
  configured: true,
  leadsLoginAvailable: true,
  humanAgentEnabled: false,
  assets: [],
  attention: 0,
  ...overrides,
});

export const buildPage = (overrides: Partial<MetaAuthorizationPage> = {}): MetaAuthorizationPage => ({
  pageId: '1001',
  name: 'Corban Consignado',
  pictureUrl: null,
  category: 'Serviços financeiros',
  canConnect: true,
  availability: 'AVAILABLE',
  connectedAssetId: null,
  instagram: null,
  ...overrides,
});

export const buildAuthorization = (overrides: Partial<MetaAuthorizationAssets> = {}): MetaAuthorizationAssets => ({
  authorizationId: 'auth-1',
  purpose: 'messaging',
  grantedScopes: ['pages_messaging'],
  missingScopes: [],
  pages: [buildPage()],
  ...overrides,
});

export const buildForm = (overrides: Partial<MetaLeadFormView> = {}): MetaLeadFormView => ({
  id: 'form-1',
  formId: '555',
  pageId: '1001',
  assetId: 'asset-page-1',
  name: 'Consignado INSS — novembro',
  status: 'ACTIVE',
  locale: 'pt_BR',
  createdTime: '2026-10-01T00:00:00.000Z',
  leadsCount: 37,
  enabled: false,
  questions: [
    { key: 'full_name', label: 'Nome completo', type: 'FULL_NAME' },
    { key: 'phone_number', label: 'Telefone', type: 'PHONE' },
    { key: 'cpf', label: 'Qual é o seu CPF?', type: 'CUSTOM' },
  ],
  fieldMapping: {},
  queueId: null,
  ownerStrategy: 'ROUND_ROBIN',
  ownerId: null,
  tags: [],
  recordConsent: false,
  stats: { received: 0, lastLeadAt: null, failed: 0 },
  backfilledAt: null,
  issue: null,
  ...overrides,
});

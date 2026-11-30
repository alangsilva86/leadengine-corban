/**
 * Contrato da API da Meta consumido pelo web. Fonte: docs/meta-channels.md §5.1 e §5.2.
 * Mantenha em sincronia com `apps/api/src/routes/integrations/meta/*`.
 */

export type MetaLoginPurpose = 'messaging' | 'leads';

export type MetaIssue = { code: string; title: string; action: string; helpUrl?: string };

export type MetaAssetKind = 'FACEBOOK_PAGE' | 'INSTAGRAM_ACCOUNT';
export type MetaAssetStatus = 'ACTIVE' | 'NEEDS_ATTENTION' | 'DISCONNECTED';

export type MetaAssetView = {
  id: string;
  kind: MetaAssetKind;
  externalId: string;
  pageId: string;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  messagingEnabled: boolean;
  leadsEnabled: boolean;
  queueId: string | null;
  status: MetaAssetStatus;
  issue: MetaIssue | null;
  lastEventAt: string | null;
  lastCheckedAt: string | null;
  connectedAt: string;
  connectedBy: { id: string; name: string } | null;
  grantedScopes: string[];
};

export type MetaStatus = {
  configured: boolean;
  leadsLoginAvailable: boolean;
  humanAgentEnabled: boolean;
  assets: MetaAssetView[];
  attention: number;
};

export type OAuthStartResult = { url: string; state: string };

export type PageAvailability = 'AVAILABLE' | 'CONNECTED_HERE' | 'CONNECTED_ELSEWHERE' | 'INSUFFICIENT_ROLE';
export type InstagramAvailability = 'AVAILABLE' | 'CONNECTED_HERE' | 'CONNECTED_ELSEWHERE';

export type MetaAuthorizationPage = {
  pageId: string;
  name: string;
  pictureUrl: string | null;
  category: string | null;
  canConnect: boolean;
  availability: PageAvailability;
  connectedAssetId: string | null;
  instagram: null | {
    igId: string;
    username: string;
    name: string | null;
    pictureUrl: string | null;
    availability: InstagramAvailability;
    connectedAssetId: string | null;
  };
};

export type MetaAuthorizationAssets = {
  authorizationId: string;
  purpose: MetaLoginPurpose;
  grantedScopes: string[];
  missingScopes: string[];
  pages: MetaAuthorizationPage[];
};

export type MetaAssetSelection = {
  pageId: string;
  messenger: boolean;
  instagram: boolean;
  leads: boolean;
  queueId?: string | null;
};

export type ConnectAssetsResult = {
  assets: MetaAssetView[];
  results: Array<{ pageId: string; ok: boolean; issue?: MetaIssue | null }>;
};

export type ListenResult = { received: boolean; lastEventAt: string | null };

export type CrmFieldTarget =
  | 'contact.fullName'
  | 'contact.firstName'
  | 'contact.lastName'
  | 'contact.phone'
  | 'contact.email'
  | 'contact.document'
  | 'contact.birthDate'
  | 'contact.city'
  | 'contact.state'
  | 'custom.benefitNumber'
  | 'custom.employer'
  | 'custom.agreement'
  | `custom.${string}`
  | 'ignore';

export type FieldMappingOrigin = 'auto' | 'suggested' | 'manual';
export type FieldMapping = Record<string, { target: CrmFieldTarget; origin: FieldMappingOrigin }>;

export type OwnerStrategy = 'ROUND_ROBIN' | 'FIXED' | 'UNASSIGNED';

export type MetaLeadFormView = {
  id: string;
  formId: string;
  pageId: string;
  assetId: string;
  name: string;
  status: string;
  locale: string | null;
  createdTime: string | null;
  leadsCount: number;
  enabled: boolean;
  questions: Array<{ key: string; label: string; type: string }>;
  fieldMapping: FieldMapping;
  queueId: string | null;
  ownerStrategy: OwnerStrategy;
  ownerId: string | null;
  tags: string[];
  recordConsent: boolean;
  stats: { received: number; lastLeadAt: string | null; failed: number };
  backfilledAt: string | null;
  issue: MetaIssue | null;
};

export type MappingSuggestion = { fieldMapping: FieldMapping; sample: Record<string, string> | null };

export type UpdateLeadFormInput = Partial<
  Pick<MetaLeadFormView, 'enabled' | 'fieldMapping' | 'queueId' | 'ownerStrategy' | 'ownerId' | 'tags' | 'recordConsent'>
>;

export type BackfillPreview = { available: number; since: string };
export type BackfillStart = { jobStarted: true; available: number };

export type TestLeadStart = { intakeId: string | null; leadgenId: string };
export type TestLeadStepId = 'received' | 'read' | 'contact' | 'assigned';
export type TestLeadProgress = {
  steps: Array<{ id: TestLeadStepId; status: 'pending' | 'ok' | 'error'; label: string; detail?: string }>;
  issue: MetaIssue | null;
  contactId: string | null;
  leadId: string | null;
};

export type MetaLeadIntake = {
  id: string;
  leadgenId: string;
  submittedAt: string | null;
  status: string;
  source: string | null;
  isTest: boolean;
  matchedExisting: boolean;
  contactId: string | null;
  leadId: string | null;
  errorCode: string | null;
  issue: MetaIssue | null;
};

/** Mensagem que a página de retorno do login (servida pela API) envia ao `window.opener`. */
export type MetaOAuthMessage =
  | { source: 'leadengine-meta'; type: 'meta:authorized'; authorizationId: string; purpose: MetaLoginPurpose }
  | { source: 'leadengine-meta'; type: 'meta:error'; code: string; message?: string | undefined };

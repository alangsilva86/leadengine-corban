/**
 * Dados sintéticos para testes e stories (forma de GET /api/contacts/:contactId/vinculos).
 * Nomes, matrículas e valores são inventados.
 */

/** Referência fixa: as idades das leituras não mudam com o dia em que o teste roda. */
export const FIXTURE_NOW = Date.parse('2027-03-20T15:00:00.000Z');

const DAY = 24 * 60 * 60 * 1000;

export const daysAgo = (days, now = FIXTURE_NOW) => new Date(now - days * DAY).toISOString();

export const buildMargin = (overrides = {}) => ({
  product: 'PAYROLL_LOAN',
  totalCents: 185040,
  reservedCents: 61535,
  availableCents: 123505,
  availability: 'AVAILABLE',
  referencePeriod: '2027-03',
  observedAt: daysAgo(3),
  sourceOrigin: 'https://portal.exemplo.gov.br',
  ...overrides,
});

export const buildVinculo = (overrides = {}) => ({
  id: 'vinc-1',
  source: 'margens',
  externalId: 'mg-vinc-0001',
  convenio: { id: 'conv-go', name: 'Governo do Estado de Goiás' },
  orgSeen: 'Secretaria de Estado da Educação',
  matricula: '0012345-6',
  nameSeen: 'Maria Teste da Silva',
  cpfMasked: '•••.456.789-••',
  bondType: 'Efetivo',
  situation: 'Ativo',
  admissionDate: '2010-03-12',
  lotacao: 'Colégio Estadual Exemplo',
  observedAt: daysAgo(3),
  handedOffAt: daysAgo(2),
  contacts: {
    source: 'Base cadastral Exemplo',
    enrichedAt: daysAgo(2),
    expiresAt: new Date(FIXTURE_NOW + 88 * DAY).toISOString(),
    expiredAt: null,
    expired: false,
  },
  suppression: { suppressed: false, reason: null, at: null },
  refreshRequestedAt: null,
  margins: [
    buildMargin(),
    buildMargin({ product: 'CREDIT_CARD', totalCents: 46260, reservedCents: 0, availableCents: 46260 }),
  ],
  createdAt: daysAgo(2),
  updatedAt: daysAgo(2),
  ...overrides,
});

export const buildVinculos = (items = [buildVinculo()], overrides = {}) => ({
  contactId: 'contact-1',
  contact: { isBlocked: false, deceasedAt: null, suppressions: [] },
  suppressed: false,
  items,
  ...overrides,
});

export const singleVinculo = buildVinculos();

export const multipleVinculos = buildVinculos([
  buildVinculo(),
  buildVinculo({
    id: 'vinc-2',
    externalId: 'mg-vinc-0002',
    convenio: { id: 'conv-gyn', name: 'Prefeitura de Goiânia' },
    orgSeen: 'Secretaria Municipal de Saúde',
    matricula: '778899',
    situation: 'Ativo',
    admissionDate: '2018-08-01',
    lotacao: null,
    margins: [buildMargin({ totalCents: 92000, reservedCents: 92000, availableCents: 0, availability: 'ZERO' })],
  }),
]);

export const staleVinculo = buildVinculos([
  buildVinculo({
    observedAt: daysAgo(47),
    margins: [buildMargin({ observedAt: daysAgo(47), referencePeriod: '2027-01' })],
  }),
]);

/** Um produto por estado sem valor para trabalhar. */
export const noValueVinculo = buildVinculos([
  buildVinculo({
    margins: [
      buildMargin({ availableCents: 0, availability: 'ZERO' }),
      buildMargin({ product: 'CREDIT_CARD', totalCents: 46260, reservedCents: 49770, availableCents: -3510, availability: 'NEGATIVE' }),
      buildMargin({ product: 'BENEFIT', totalCents: null, reservedCents: null, availableCents: null, availability: 'BLOCKED' }),
      buildMargin({ product: 'BENEFIT_PURCHASE', totalCents: null, reservedCents: null, availableCents: null, availability: 'NOT_OFFERED' }),
      buildMargin({ product: 'BENEFIT_WITHDRAWAL', totalCents: null, reservedCents: null, availableCents: null, availability: 'ABSENT' }),
    ],
  }),
]);

export const doNotContactVinculo = buildVinculos(
  [buildVinculo({ suppression: { suppressed: true, reason: 'DO_NOT_CONTACT', at: daysAgo(1) } })],
  {
    suppressed: true,
    contact: {
      isBlocked: false,
      deceasedAt: null,
      suppressions: [
        { id: 'sup-1', reason: 'OPT_OUT', phoneLast4: '4321', source: 'margens', createdById: null, createdAt: daysAgo(1), expiresAt: null },
      ],
    },
  },
);

export const deceasedVinculo = buildVinculos(
  [buildVinculo({ suppression: { suppressed: true, reason: 'DECEASED', at: daysAgo(5) } })],
  {
    suppressed: true,
    contact: {
      isBlocked: true,
      deceasedAt: daysAgo(5),
      suppressions: [
        { id: 'sup-2', reason: 'DECEASED', phoneLast4: '4321', source: 'margens', createdById: null, createdAt: daysAgo(5), expiresAt: null },
      ],
    },
  },
);

export const refreshRequestedVinculo = buildVinculos([buildVinculo({ refreshRequestedAt: new Date(FIXTURE_NOW - 2 * 60 * 60 * 1000).toISOString() })]);

export const credentials = [
  {
    id: 'cred-1',
    provider: 'margens',
    keyId: 'mgk_0f1e2d3c4b5a69788796a5b4',
    label: 'Margens produção',
    createdById: 'user-admin',
    createdAt: daysAgo(40),
    revokedAt: null,
    revokedById: null,
    lastUsedAt: daysAgo(0),
    active: true,
  },
  {
    id: 'cred-2',
    provider: 'margens',
    keyId: 'mgk_aabbccddeeff001122334455',
    label: 'Margens homologação',
    createdById: 'user-admin',
    createdAt: daysAgo(90),
    revokedAt: daysAgo(30),
    revokedById: 'user-admin',
    lastUsedAt: null,
    active: false,
  },
];

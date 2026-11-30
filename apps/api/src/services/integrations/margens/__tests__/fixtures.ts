import { randomUUID } from 'node:crypto';

/** Dados sintéticos para os testes da integração Margens. Nenhum CPF, telefone ou nome real. */

export const NOW = new Date('2026-11-24T14:00:00.000Z');
export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

export const PHONE_A = '+5562991110001';
export const PHONE_B = '+5562991110002';
export const PHONE_C = '+5562991110003';
export const PERSON_KEY_1 = 'a'.repeat(64);
export const PERSON_KEY_2 = 'b'.repeat(64);

type Json = Record<string, unknown>;

export const margin = (overrides: Json = {}): Json => ({
  product: 'PAYROLL_LOAN',
  totalCents: 150_000,
  reservedCents: 50_000,
  availableCents: 100_000,
  availability: 'AVAILABLE',
  referencePeriod: '2026-11',
  observedAt: '2026-11-24T12:00:00.000Z',
  sourceOrigin: 'https://portal.exemplo.gov.br',
  ...overrides,
});

export const phone = (e164: string, overrides: Json = {}): Json => ({ e164, kind: 'MOBILE', whatsapp: true, ranking: 1, ...overrides });

export const contacts = (phones: Json[] = [phone(PHONE_A)], overrides: Json = {}): Json => ({
  phones,
  emails: [],
  enrichedAt: '2026-11-24T12:30:00.000Z',
  source: 'Fonte Cadastral Teste',
  expiresAt: '2026-12-24T12:30:00.000Z',
  ...overrides,
});

export const vinculo = (overrides: Json = {}): Json => ({
  vinculoId: 'vin_001',
  convenioId: 'conv_go',
  convenioName: 'Governo de Teste',
  orgSeen: 'Secretaria de Teste',
  matricula: '000123',
  nameSeen: 'Pessoa Sintética Um',
  cpfMasked: '•••.111.222-••',
  personKey: PERSON_KEY_1,
  bondType: 'EFETIVO',
  situation: 'ATIVO',
  admissionDate: '2010-03-01',
  lotacao: 'Unidade Teste',
  margins: [margin()],
  observedAt: '2026-11-24T12:00:00.000Z',
  ...overrides,
});

export const consent = (overrides: Json = {}): Json => ({
  legalBasis: 'CONSENT',
  source: 'DIRECT',
  channel: 'CALL',
  collectedAt: '2026-11-24T13:00:00.000Z',
  consentText: 'Posso enviar a proposta pelo WhatsApp neste número? Sim.',
  phoneE164: PHONE_A,
  attestedBy: { id: 'mg-user-1', displayName: 'Operadora Teste' },
  ...overrides,
});

const envelope = (type: string, data: Json, overrides: Json = {}): Json => ({
  id: randomUUID(),
  type,
  version: 1,
  occurredAt: '2026-11-24T13:30:00.000Z',
  data,
  ...overrides,
});

export const handoffEvent = (data: Json = {}, overrides: Json = {}): Json =>
  envelope(
    'vinculo.handoff',
    { vinculo: vinculo(), contacts: contacts(), requestedBy: { id: 'mg-user-1', displayName: 'Operadora Teste' }, ...data },
    overrides
  );

export const marginUpdatedEvent = (data: Json = {}, overrides: Json = {}): Json =>
  envelope(
    'vinculo.margin_updated',
    { vinculoId: 'vin_001', margins: [margin({ availableCents: 80_000, observedAt: '2026-11-24T13:00:00.000Z' })], observedAt: '2026-11-24T13:00:00.000Z', ...data },
    overrides
  );

export const contactsUpdatedEvent = (data: Json = {}, overrides: Json = {}): Json =>
  envelope('vinculo.contacts_updated', { vinculoId: 'vin_001', contacts: contacts([phone(PHONE_B)]), ...data }, overrides);

export const suppressedEvent = (data: Json = {}, overrides: Json = {}): Json =>
  envelope('vinculo.suppressed', { vinculoId: 'vin_001', personKey: PERSON_KEY_1, reason: 'DO_NOT_CONTACT', phones: [PHONE_A], ...data }, overrides);

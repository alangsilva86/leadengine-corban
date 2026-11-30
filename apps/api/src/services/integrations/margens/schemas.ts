import { z } from 'zod';

import { fingerprintPhone } from '../../outreach/phone-hash';
import {
  INTEGRATION_CONTRACT_VERSION,
  MAX_EVENTS_PER_REQUEST,
  type MarginAvailability,
  type MarginProduct,
  type MargensEventType,
} from './contract';

/**
 * Validação dos eventos do Margens (contract.ts), um schema por tipo. Campos desconhecidos são ignorados (o
 * contrato pode ganhar campos opcionais sem quebrar o receptor); o que é lido é conferido com rigor.
 *
 * Exceção, por contrato: dentro de `contacts`, um item ilegível NUNCA rejeita o evento. E-mail malformado, telefone
 * fora de E.164, item que não é objeto e o que passar de 30 de cada são descartados em silêncio (um `ranking` que não
 * seja inteiro perde só o ranking); o evento segue com o que for aproveitável e a contagem do que saiu fica em
 * `discarded`, para o registro interno. Um e-mail como "joao.@exemplo.com" não pode custar o lead inteiro.
 *
 * O consentimento de `vinculo.handoff` NÃO é validado aqui: declaração inválida não rejeita o encaminhamento (o lead
 * entra sem consentimento, com o aviso CONSENT_INVALID) — ver consent-attestation.ts. Em `vinculo.suppressed` os
 * telefones são conferidos à parte: o ruim vira o aviso INVALID_PHONE e os demais são suprimidos mesmo assim.
 */

export const MARGIN_PRODUCTS = [
  'PAYROLL_LOAN',
  'CREDIT_CARD',
  'BENEFIT_PURCHASE',
  'BENEFIT_WITHDRAWAL',
  'BENEFIT',
  'EVENTUAL',
] as const satisfies readonly MarginProduct[];

export const MARGIN_AVAILABILITIES = [
  'AVAILABLE',
  'ZERO',
  'NEGATIVE',
  'ABSENT',
  'NOT_OFFERED',
  'BLOCKED',
] as const satisfies readonly MarginAvailability[];

export const MARGENS_EVENT_TYPES = [
  'vinculo.handoff',
  'vinculo.margin_updated',
  'vinculo.contacts_updated',
  'vinculo.suppressed',
] as const satisfies readonly MargensEventType[];

/** E.164 com "+": 8 a 15 dígitos, sem zero à esquerda. */
export const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

/** E.164 que a lista de supressão consegue identificar (tem forma canônica e, portanto, hash). */
export const isUsableE164 = (value: string): boolean => E164_PATTERN.test(value) && fingerprintPhone(value) !== null;

/** Contrato: até 30 telefones e 30 e-mails por conjunto; o excedente é descartado. */
export const MAX_CONTACT_ITEMS = 30;
/** Teto de números Não Me Perturbe aproveitados por conjunto. */
export const MAX_BLOCKED_PHONES = 100;

const INT32_MAX = 2_147_483_647;

const isoDateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
/** Centavos inteiros (cabem em INTEGER). `null` = o portal não exibiu; ausente = tipo não lido. */
const cents = z.number().int().min(-INT32_MAX).max(INT32_MAX).nullable().optional();
const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).optional();

/** Quantos dígitos tem a máscara: a do contrato (•••.DDD.DDD-••) mostra 6; com mais que isso não é máscara. */
const MAX_MASKED_CPF_DIGITS = 6;

const MarginSnapshotSchema = z.object({
  product: z.enum(MARGIN_PRODUCTS),
  totalCents: cents,
  reservedCents: cents,
  availableCents: cents,
  availability: z.enum(MARGIN_AVAILABILITIES),
  referencePeriod: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  observedAt: isoDateTime,
  sourceOrigin: text(300),
});

export type ParsedMarginSnapshot = z.infer<typeof MarginSnapshotSchema>;

/** Um produto aparece uma vez por leitura: a margem vigente é única por vínculo + produto. */
const MarginListSchema = z
  .array(MarginSnapshotSchema)
  .max(20)
  .refine((margins) => new Set(margins.map((margin) => margin.product)).size === margins.length, {
    message: 'Produto repetido na lista de margens.',
  });

/**
 * Um telefone de `contacts.phones`. O que identifica o telefone (número, tipo, marca de Não Me Perturbe) precisa
 * estar legível, senão o item é descartado; os atributos de preferência (WhatsApp, verificado, ranking) ilegíveis
 * são só ignorados — o telefone continua valendo.
 */
const PhoneSnapshotSchema = z.object({
  e164: z.string().trim().refine(isUsableE164),
  kind: z.enum(['MOBILE', 'LANDLINE']),
  whatsapp: z.boolean().optional().catch(undefined),
  verified: z.boolean().optional().catch(undefined),
  ranking: z.number().int().min(0).max(10_000).optional().catch(undefined),
  doNotDisturb: z.boolean().nullable().optional(),
});

export type ParsedPhoneSnapshot = z.infer<typeof PhoneSnapshotSchema>;

const EmailSchema = z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(254));
const BlockedPhoneSchema = z.string().trim().refine(isUsableE164);

/** Fica com os itens legíveis, na ordem em que vieram; o resto é descartado sem rejeitar o evento. */
const keepReadable = <T>(items: readonly unknown[], schema: z.ZodType<T>): T[] => {
  const kept: T[] = [];
  for (const item of items) {
    const parsed = schema.safeParse(item);
    if (parsed.success) kept.push(parsed.data);
  }
  return kept;
};

const ContactsSnapshotSchema = z
  .object({
    phones: z.array(z.unknown()),
    blockedPhones: z.array(z.unknown()).optional(),
    emails: z.array(z.unknown()),
    enrichedAt: isoDateTime,
    source: text(200),
    expiresAt: isoDateTime.optional(),
  })
  .transform((raw) => {
    const phones = keepReadable(raw.phones, PhoneSnapshotSchema).slice(0, MAX_CONTACT_ITEMS);
    const emails = [...new Set(keepReadable(raw.emails, EmailSchema))].slice(0, MAX_CONTACT_ITEMS);
    const blockedPhones = [...new Set(keepReadable(raw.blockedPhones ?? [], BlockedPhoneSchema))].slice(0, MAX_BLOCKED_PHONES);
    return {
      /** Conjunto COMPLETO e atual de telefones do vínculo (só os legíveis, até 30). */
      phones,
      /** Números que a fonte marcou como Não Me Perturbe: vão para a supressão, nunca para o contato. */
      blockedPhones,
      emails,
      enrichedAt: raw.enrichedAt,
      source: raw.source,
      expiresAt: raw.expiresAt ?? null,
      /** Quantos itens foram descartados (ilegíveis, repetidos ou acima do limite). Só contagem: nenhum dado. */
      discarded: {
        phones: raw.phones.length - phones.length,
        emails: raw.emails.length - emails.length,
        blockedPhones: (raw.blockedPhones?.length ?? 0) - blockedPhones.length,
      },
    };
  });

export type ParsedContactsSnapshot = z.infer<typeof ContactsSnapshotSchema>;

const ActorRefSchema = z.object({ id: text(200), displayName: text(200) });

export type ParsedActorRef = z.infer<typeof ActorRefSchema>;

const VinculoSnapshotSchema = z.object({
  vinculoId: text(200),
  convenioId: text(200),
  convenioName: text(300),
  orgSeen: text(300),
  // Um dos portais pode não exibir a matrícula: vazia (ou ausente) não rejeita o encaminhamento.
  matricula: z
    .string()
    .trim()
    .max(100)
    .nullish()
    .transform((value) => value ?? ''),
  nameSeen: text(300),
  cpfMasked: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .refine((value) => value.replace(/\D/g, '').length <= MAX_MASKED_CPF_DIGITS, {
      message: 'cpfMasked precisa vir mascarado: o CPF completo não trafega nesta integração.',
    })
    .optional(),
  personKey: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{32,128}$/)
    .transform((value) => value.toLowerCase())
    .optional(),
  bondType: optionalText(200),
  situation: optionalText(200),
  admissionDate: z.iso.date().optional(),
  lotacao: optionalText(300),
  margins: MarginListSchema,
  observedAt: isoDateTime,
});

export type ParsedVinculoSnapshot = z.infer<typeof VinculoSnapshotSchema>;

const ApproachSchema = z.object({
  status: z.enum(['NEW', 'NO_ANSWER', 'CONTACTED', 'INTERESTED', 'NOT_INTERESTED', 'CONTRACTED', 'DO_NOT_CONTACT']),
  attempts: z.number().int().min(0).max(100_000),
  lastChannel: z.enum(['CALL', 'WHATSAPP', 'EMAIL']).optional(),
});

const HandoffDataSchema = z.object({
  vinculo: VinculoSnapshotSchema,
  contacts: ContactsSnapshotSchema.nullable(),
  /** Conferido em consent-attestation.ts: inválido vira aviso, não rejeição. */
  consent: z.unknown().optional(),
  approach: ApproachSchema.optional(),
  note: z.string().max(500).optional(),
  requestedBy: ActorRefSchema,
});

const MarginUpdatedDataSchema = z.object({
  vinculoId: text(200),
  margins: MarginListSchema,
  observedAt: isoDateTime,
  situation: optionalText(200),
});

const ContactsUpdatedDataSchema = z.object({
  vinculoId: text(200),
  contacts: ContactsSnapshotSchema.nullable(),
});

const SuppressedDataSchema = z.object({
  vinculoId: text(200),
  personKey: VinculoSnapshotSchema.shape.personKey,
  reason: z.enum(['DO_NOT_CONTACT', 'DECEASED']),
  // Formato conferido depois: telefone ruim vira aviso e os demais são suprimidos mesmo assim.
  phones: z.array(z.string().trim().max(40)).max(100),
});

export const EVENT_DATA_SCHEMAS = {
  'vinculo.handoff': HandoffDataSchema,
  'vinculo.margin_updated': MarginUpdatedDataSchema,
  'vinculo.contacts_updated': ContactsUpdatedDataSchema,
  'vinculo.suppressed': SuppressedDataSchema,
} as const;

export type HandoffData = z.infer<typeof HandoffDataSchema>;
export type MarginUpdatedData = z.infer<typeof MarginUpdatedDataSchema>;
export type ContactsUpdatedData = z.infer<typeof ContactsUpdatedDataSchema>;
export type SuppressedData = z.infer<typeof SuppressedDataSchema>;

/** Cabeçalho comum: `id` é a chave de idempotência; `version` e `type` são conferidos fora, com código próprio. */
export const EnvelopeSchema = z.object({
  id: z.guid(),
  type: z.string(),
  version: z.number(),
  occurredAt: isoDateTime,
  data: z.unknown(),
});

export type ParsedEnvelope = z.infer<typeof EnvelopeSchema>;

export type ParsedMargensEvent =
  | { id: string; type: 'vinculo.handoff'; occurredAt: Date; data: HandoffData }
  | { id: string; type: 'vinculo.margin_updated'; occurredAt: Date; data: MarginUpdatedData }
  | { id: string; type: 'vinculo.contacts_updated'; occurredAt: Date; data: ContactsUpdatedData }
  | { id: string; type: 'vinculo.suppressed'; occurredAt: Date; data: SuppressedData };

export const EventsRequestSchema = z.object({
  events: z.array(z.unknown()).min(1).max(MAX_EVENTS_PER_REQUEST),
});

export const isSupportedVersion = (version: number): boolean => version === INTEGRATION_CONTRACT_VERSION;

export const isMargensEventType = (type: string): type is MargensEventType =>
  (MARGENS_EVENT_TYPES as readonly string[]).includes(type);

/**
 * Declaração de consentimento (ConsentAttestation). Só a forma: as regras que dependem do contato (telefone
 * enviado e associado, supressão) ficam em consent-attestation.ts.
 */
export const ConsentAttestationSchema = z.object({
  legalBasis: z.literal('CONSENT'),
  source: z.literal('DIRECT'),
  channel: z.enum(['CALL', 'IN_PERSON', 'OTHER']),
  collectedAt: isoDateTime,
  consentText: z.string().trim().min(1).max(5_000),
  phoneE164: z.string().trim().regex(E164_PATTERN),
  attestedBy: ActorRefSchema,
});

export type ParsedConsentAttestation = z.infer<typeof ConsentAttestationSchema>;

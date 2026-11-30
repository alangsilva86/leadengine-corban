import { ValidationError } from '@ticketz/core';
import { z } from 'zod';

import { prisma } from '../../lib/prisma';
import {
  DEFAULT_CONTACT_HOURS,
  DEFAULT_TIMEZONE,
  isValidTimeZone,
  normalizeClosedDates,
  parseTimeOfDay,
  type ContactHours,
  type TimeWindow,
} from './hours';
import { OutreachPolicyError } from './errors';

/**
 * Configurações de outreach por tenant: `tenants.settings.outreach` (JSON, sem migração).
 *
 * Padrão = desligado (`enabled:false`): só respostas na janela de 24 h, como antes. Os limites só podem ficar
 * MAIS restritivos que os padrões: valores mais permissivos são ajustados para o padrão (clamp), nunca aceitos.
 */

export type OutreachIdentity = {
  companyName: string | null;
  cnpj: string | null;
  partnerBank: string | null;
};

/** Cada limite e a direção que o torna mais restritivo. */
const LIMIT_DEFINITIONS = {
  /** Teto absoluto de primeiros contatos/dia por número. */
  dailyCap: { default: 80, stricter: 'lower', bound: 1 },
  /** Teto de primeiros contatos/dia do TENANT, somando todos os números (vários números não multiplicam o volume). */
  tenantDailyCap: { default: 80, stricter: 'lower', bound: 1 },
  /** Rampa: início (primeira semana). */
  rampStart: { default: 20, stricter: 'lower', bound: 1 },
  /** Rampa: acréscimo por semana completa desde a primeira conexão. */
  rampStepPerWeek: { default: 10, stricter: 'lower', bound: 0 },
  /** Intervalo mínimo entre primeiros contatos do mesmo número. */
  pacingSeconds: { default: 90, stricter: 'higher', bound: 3_600 },
  /** Número novo: só respostas até X horas após a primeira conexão. */
  newNumberHours: { default: 72, stricter: 'higher', bound: 720 },
  /** Intervalo mínimo até o único lembrete (follow-up) sem resposta. */
  followUpHours: { default: 72, stricter: 'higher', bound: 720 },
  /** Mensagens sem resposta que disparam a pausa do contato. */
  maxUnanswered: { default: 2, stricter: 'lower', bound: 1 },
  /** Pausa do contato depois de `maxUnanswered` mensagens sem resposta. */
  cooldownDays: { default: 90, stricter: 'higher', bound: 365 },
  /** Fração da cota de conversas novas informada pelo WhatsApp que pode ser usada. */
  quotaUsageShare: { default: 0.8, stricter: 'lower', bound: 0.1 },
  /** Saúde: amostra mínima de primeiros contatos na janela para avaliar. */
  healthMinSample: { default: 20, stricter: 'lower', bound: 5 },
  /** Saúde: taxa de resposta (7 dias) abaixo da qual o orçamento cai pela metade. */
  replyRateHalveBelow: { default: 0.1, stricter: 'higher', bound: 0.5 },
  /** Saúde: taxa de resposta (7 dias) abaixo da qual os primeiros contatos pausam. */
  replyRatePauseBelow: { default: 0.05, stricter: 'higher', bound: 0.5 },
  replyRatePauseDays: { default: 7, stricter: 'higher', bound: 30 },
  /** "Possível bloqueio": fração sem DELIVERED/READ (48 h+) entre os últimos 50 primeiros contatos. */
  possibleBlockRate: { default: 0.05, stricter: 'lower', bound: 0.01 },
  possibleBlockPauseHours: { default: 24, stricter: 'higher', bound: 168 },
  /** Folga depois do fim de uma restrição de contato (timelock) ou de um ack 463. */
  restrictionBufferHours: { default: 24, stricter: 'higher', bound: 168 },
  /** Dias com orçamento pela metade depois que uma restrição termina. */
  postRestrictionDays: { default: 7, stricter: 'higher', bound: 30 },
} as const satisfies Record<string, { default: number; stricter: 'lower' | 'higher'; bound: number }>;

export type OutreachLimitKey = keyof typeof LIMIT_DEFINITIONS;
export type OutreachLimits = Record<OutreachLimitKey, number>;

export const DEFAULT_OUTREACH_LIMITS: OutreachLimits = Object.freeze(
  Object.fromEntries(Object.entries(LIMIT_DEFINITIONS).map(([key, def]) => [key, def.default]))
) as OutreachLimits;

export const OUTREACH_LIMIT_KEYS = Object.keys(LIMIT_DEFINITIONS) as OutreachLimitKey[];

const INTEGER_LIMITS = new Set<OutreachLimitKey>([
  'dailyCap',
  'tenantDailyCap',
  'rampStart',
  'rampStepPerWeek',
  'pacingSeconds',
  'newNumberHours',
  'followUpHours',
  'maxUnanswered',
  'cooldownDays',
  'healthMinSample',
  'replyRatePauseDays',
  'possibleBlockPauseHours',
  'restrictionBufferHours',
  'postRestrictionDays',
]);

/** Aplica só o que for mais restritivo que o padrão (dentro do limite `bound`). */
export const normalizeLimits = (raw: unknown): OutreachLimits => {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const limits = { ...DEFAULT_OUTREACH_LIMITS };
  for (const key of OUTREACH_LIMIT_KEYS) {
    const definition = LIMIT_DEFINITIONS[key];
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      continue;
    }
    const candidate = INTEGER_LIMITS.has(key) ? Math.round(value) : value;
    limits[key] =
      definition.stricter === 'lower'
        ? Math.min(definition.default, Math.max(definition.bound, candidate))
        : Math.max(definition.default, Math.min(definition.bound, candidate));
  }
  if (limits.replyRatePauseBelow > limits.replyRateHalveBelow) {
    limits.replyRateHalveBelow = limits.replyRatePauseBelow;
  }
  return limits;
};

export const DEFAULT_OPT_OUT_CONFIRMATION =
  'Pronto! Você não vai mais receber mensagens nossas por aqui. Se mudar de ideia, é só nos escrever.';

export const DEFAULT_FIRST_MESSAGE_TEMPLATE =
  'Olá{{nome}}, aqui é {{agente}}, da {{empresa}} (CNPJ {{cnpj}}), correspondente bancário do {{banco}}. ' +
  'Estou falando com você porque {{motivo}}. Recebemos seu contato por {{origem}}. ' +
  'Se não quiser receber nossas mensagens, responda SAIR.';

/** Tamanho máximo do texto de referência do parecer jurídico. */
export const LEGAL_OPINION_REFERENCE_MAX = 300;

/**
 * Abordagem por legítimo interesse (LGPD art. 7º, IX) dos leads que chegam do Margens, validada por parecer jurídico
 * da empresa. Desligada por padrão; só o ADMIN liga, informando a referência do parecer. Ligada, o primeiro contato
 * passa também com o registro de legítimo interesse que a integração grava para o telefone principal do contato
 * (checagem 3 da política); todas as outras checagens continuam iguais.
 *
 * `enabledAt`/`enabledById` = última vez que foi ligada e por quem; `disabledAt`/`disabledById` = última vez que foi
 * desligada. Só ids de usuário e datas (nenhum dado pessoal); o histórico completo fica em `outreach_events`
 * (SETTINGS_CHANGED).
 */
export type LegitimateInterestSettings = {
  enabled: boolean;
  reference: string | null;
  enabledAt: string | null;
  enabledById: string | null;
  disabledAt: string | null;
  disabledById: string | null;
};

export type OutreachLegalBasisSettings = {
  legitimateInterest: LegitimateInterestSettings;
};

export type OutreachSettings = {
  enabled: boolean;
  identity: OutreachIdentity;
  timezone: string;
  contactHours: ContactHours;
  extraClosedDates: string[];
  optOutConfirmation: string;
  firstMessageTemplate: string;
  limits: OutreachLimits;
  legalBasis: OutreachLegalBasisSettings;
};

export const DEFAULT_LEGITIMATE_INTEREST: LegitimateInterestSettings = Object.freeze({
  enabled: false,
  reference: null,
  enabledAt: null,
  enabledById: null,
  disabledAt: null,
  disabledById: null,
}) as LegitimateInterestSettings;

export const DEFAULT_OUTREACH_SETTINGS: OutreachSettings = Object.freeze({
  enabled: false,
  identity: { companyName: null, cnpj: null, partnerBank: null },
  timezone: DEFAULT_TIMEZONE,
  contactHours: DEFAULT_CONTACT_HOURS,
  extraClosedDates: [],
  optOutConfirmation: DEFAULT_OPT_OUT_CONFIRMATION,
  firstMessageTemplate: DEFAULT_FIRST_MESSAGE_TEMPLATE,
  limits: DEFAULT_OUTREACH_LIMITS,
  legalBasis: { legitimateInterest: DEFAULT_LEGITIMATE_INTEREST },
}) as OutreachSettings;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const readTrimmed = (value: unknown, maxLength = 500): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : null;
};

/** Janela configurada, recortada para dentro da janela padrão (só pode encolher). */
const clampWindow = (raw: unknown, fallback: TimeWindow | null, allowClosed: boolean): TimeWindow | null => {
  if (raw === null && allowClosed) {
    return null;
  }
  if (!fallback) {
    return null;
  }
  if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== 'string' || typeof raw[1] !== 'string') {
    return fallback;
  }
  const start = parseTimeOfDay(raw[0]);
  const end = parseTimeOfDay(raw[1]);
  const defaultStart = parseTimeOfDay(fallback[0]) ?? 0;
  const defaultEnd = parseTimeOfDay(fallback[1]) ?? 0;
  if (start === null || end === null) {
    return fallback;
  }
  const clampedStart = Math.max(start, defaultStart);
  const clampedEnd = Math.min(end, defaultEnd);
  if (clampedStart >= clampedEnd) {
    return allowClosed ? null : fallback;
  }
  return [raw[0] < fallback[0] ? fallback[0] : raw[0], raw[1] > fallback[1] ? fallback[1] : raw[1]] as const;
};

const readIsoDate = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

const readId = (value: unknown): string | null => readTrimmed(value, 200);

/** Ligada só com referência do parecer: um `enabled:true` sem referência (gravado por fora) não vale. */
const parseLegitimateInterest = (raw: unknown): LegitimateInterestSettings => {
  const source = asRecord(raw);
  const reference = readTrimmed(source.reference, LEGAL_OPINION_REFERENCE_MAX);
  return {
    enabled: source.enabled === true && reference !== null,
    reference,
    enabledAt: readIsoDate(source.enabledAt),
    enabledById: readId(source.enabledById),
    disabledAt: readIsoDate(source.disabledAt),
    disabledById: readId(source.disabledById),
  };
};

/** Lê `settings.outreach` (e `settings.timezone` como fallback de fuso) já normalizado. */
export const parseOutreachSettings = (tenantSettings: unknown): OutreachSettings => {
  const settings = asRecord(tenantSettings);
  const outreach = asRecord(settings.outreach);
  const identity = asRecord(outreach.identity);
  const hours = asRecord(outreach.contactHours);
  const timezoneCandidate = [outreach.timezone, settings.timezone].find(
    (value): value is string => typeof value === 'string' && isValidTimeZone(value.trim())
  );

  return {
    enabled: outreach.enabled === true,
    identity: {
      companyName: readTrimmed(identity.companyName, 200),
      cnpj: readTrimmed(identity.cnpj, 32),
      partnerBank: readTrimmed(identity.partnerBank, 200),
    },
    timezone: timezoneCandidate ? timezoneCandidate.trim() : DEFAULT_TIMEZONE,
    contactHours: {
      weekdays: clampWindow(hours.weekdays, DEFAULT_CONTACT_HOURS.weekdays, false) ?? DEFAULT_CONTACT_HOURS.weekdays,
      saturday: clampWindow(hours.saturday, DEFAULT_CONTACT_HOURS.saturday, true),
    },
    extraClosedDates: normalizeClosedDates(Array.isArray(outreach.extraClosedDates) ? outreach.extraClosedDates : []),
    optOutConfirmation: readTrimmed(outreach.optOutConfirmation, 1_000) ?? DEFAULT_OPT_OUT_CONFIRMATION,
    firstMessageTemplate: readTrimmed(outreach.firstMessageTemplate, 2_000) ?? DEFAULT_FIRST_MESSAGE_TEMPLATE,
    limits: normalizeLimits(outreach.limits),
    legalBasis: { legitimateInterest: parseLegitimateInterest(asRecord(outreach.legalBasis).legitimateInterest) },
  };
};

export const hasCompleteIdentity = (identity: OutreachIdentity): boolean =>
  Boolean(identity.companyName && identity.cnpj && identity.partnerBank);

export const loadOutreachSettings = async (tenantId: string): Promise<OutreachSettings> => {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
  return parseOutreachSettings(tenant?.settings ?? null);
};

const TimeSchema = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Use o formato HH:MM.');
const WindowSchema = z.tuple([TimeSchema, TimeSchema]);
const LimitsSchema = z
  .object(
    Object.fromEntries(OUTREACH_LIMIT_KEYS.map((key) => [key, z.number().optional()])) as Record<
      OutreachLimitKey,
      z.ZodOptional<z.ZodNumber>
    >
  )
  .strict();

/** Corpo de PUT /api/outreach/settings (parcial: campos ausentes mantêm o valor salvo). */
export const OutreachSettingsUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    identity: z
      .object({
        companyName: z.string().trim().max(200).nullable().optional(),
        cnpj: z.string().trim().max(32).nullable().optional(),
        partnerBank: z.string().trim().max(200).nullable().optional(),
      })
      .strict()
      .optional(),
    timezone: z
      .string()
      .trim()
      .refine((value) => isValidTimeZone(value), 'Fuso horário IANA inválido.')
      .optional(),
    contactHours: z
      .object({ weekdays: WindowSchema.optional(), saturday: WindowSchema.nullable().optional() })
      .strict()
      .optional(),
    extraClosedDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use AAAA-MM-DD.')).max(366).optional(),
    optOutConfirmation: z.string().trim().min(1).max(1_000).optional(),
    firstMessageTemplate: z.string().trim().min(1).max(2_000).optional(),
    limits: LimitsSchema.optional(),
    /**
     * Base legal da abordagem. `reference` = texto de referência do parecer jurídico (obrigatório para ligar). Quem e
     * quando ligou/desligou é gravado pelo servidor, nunca vem do corpo.
     */
    legalBasis: z
      .object({
        legitimateInterest: z
          .object({
            enabled: z.boolean().optional(),
            reference: z.string().trim().max(LEGAL_OPINION_REFERENCE_MAX).nullable().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type OutreachSettingsUpdate = z.infer<typeof OutreachSettingsUpdateSchema>;

/** Mudança na base legal, para a auditoria (`outreach_events` SETTINGS_CHANGED). Sem dado pessoal. */
export type LegalBasisChange = {
  code: 'LEGITIMATE_INTEREST_ENABLED' | 'LEGITIMATE_INTEREST_DISABLED' | 'LEGITIMATE_INTEREST_REFERENCE_CHANGED';
  reference: string | null;
  previousReference: string | null;
  changedById: string | null;
  changedAt: string;
};

export type SettingsActor = { userId: string | null; now?: Date };

/** Aplica a parte `legalBasis.legitimateInterest` da atualização e diz o que mudou. */
const mergeLegitimateInterest = (
  currentRaw: unknown,
  patch: NonNullable<NonNullable<OutreachSettingsUpdate['legalBasis']>['legitimateInterest']>,
  actor: SettingsActor
): { stored: LegitimateInterestSettings; change: LegalBasisChange | null } => {
  const previous = parseLegitimateInterest(currentRaw);
  const reference = patch.reference !== undefined ? (patch.reference?.trim() || null) : previous.reference;
  const enabled = patch.enabled ?? previous.enabled;
  if (enabled && !reference) {
    throw new ValidationError('Informe a referência do parecer jurídico para ligar a abordagem por legítimo interesse.', {
      reason: 'LEGAL_OPINION_REFERENCE_REQUIRED',
      errors: [{ field: 'legalBasis.legitimateInterest.reference', message: 'Informe a referência do parecer jurídico.' }],
    });
  }
  const changedAt = (actor.now ?? new Date()).toISOString();
  const changedById = actor.userId ?? null;
  const stored: LegitimateInterestSettings = { ...previous, enabled, reference };
  let code: LegalBasisChange['code'] | null = null;
  if (enabled && !previous.enabled) {
    stored.enabledAt = changedAt;
    stored.enabledById = changedById;
    code = 'LEGITIMATE_INTEREST_ENABLED';
  } else if (!enabled && previous.enabled) {
    stored.disabledAt = changedAt;
    stored.disabledById = changedById;
    code = 'LEGITIMATE_INTEREST_DISABLED';
  } else if (reference !== previous.reference) {
    code = 'LEGITIMATE_INTEREST_REFERENCE_CHANGED';
  }
  return {
    stored,
    change: code ? { code, reference, previousReference: previous.reference, changedById, changedAt } : null,
  };
};

/**
 * Mescla a atualização no `settings.outreach` salvo e devolve o objeto a persistir + o efetivo normalizado.
 * `actor` = quem está salvando (grava quem/quando ligou ou desligou o legítimo interesse).
 */
export const mergeOutreachSettings = (
  storedTenantSettings: unknown,
  update: OutreachSettingsUpdate,
  actor: SettingsActor = { userId: null }
): { stored: Record<string, unknown>; effective: OutreachSettings; legalBasisChanges: LegalBasisChange[] } => {
  const current = asRecord(asRecord(storedTenantSettings).outreach);
  const next: Record<string, unknown> = { ...current };
  const legalBasisChanges: LegalBasisChange[] = [];
  const legitimateInterestPatch = update.legalBasis?.legitimateInterest;
  if (legitimateInterestPatch !== undefined) {
    const currentLegalBasis = asRecord(current.legalBasis);
    const merged = mergeLegitimateInterest(currentLegalBasis.legitimateInterest, legitimateInterestPatch, actor);
    next.legalBasis = { ...currentLegalBasis, legitimateInterest: merged.stored };
    if (merged.change) legalBasisChanges.push(merged.change);
  }
  if (update.enabled !== undefined) next.enabled = update.enabled;
  if (update.identity !== undefined) next.identity = { ...asRecord(current.identity), ...update.identity };
  if (update.timezone !== undefined) next.timezone = update.timezone;
  if (update.contactHours !== undefined) next.contactHours = { ...asRecord(current.contactHours), ...update.contactHours };
  if (update.extraClosedDates !== undefined) next.extraClosedDates = [...new Set(update.extraClosedDates)].sort();
  if (update.optOutConfirmation !== undefined) next.optOutConfirmation = update.optOutConfirmation;
  if (update.firstMessageTemplate !== undefined) next.firstMessageTemplate = update.firstMessageTemplate;
  if (update.limits !== undefined) next.limits = { ...asRecord(current.limits), ...update.limits };

  const effective = parseOutreachSettings({ ...asRecord(storedTenantSettings), outreach: next });
  if (effective.enabled && !hasCompleteIdentity(effective.identity)) {
    const missing = (['companyName', 'cnpj', 'partnerBank'] as const).filter((key) => !effective.identity[key]);
    throw new OutreachPolicyError('OUTREACH_IDENTITY_REQUIRED', { missing });
  }
  // Persistimos a forma normalizada (limites já recortados) para o que é lido ser o que foi salvo.
  const stored: Record<string, unknown> = {
    ...next,
    enabled: effective.enabled,
    identity: effective.identity,
    timezone: effective.timezone,
    contactHours: effective.contactHours,
    extraClosedDates: effective.extraClosedDates,
    limits: Object.fromEntries(
      OUTREACH_LIMIT_KEYS.filter((key) => effective.limits[key] !== DEFAULT_OUTREACH_LIMITS[key]).map((key) => [
        key,
        effective.limits[key],
      ])
    ),
  };
  return { stored, effective, legalBasisChanges };
};

/** Grava `settings.outreach` com jsonb_set (não sobrescreve outras chaves de `settings` gravadas em paralelo). */
export const saveOutreachSettings = async (tenantId: string, stored: Record<string, unknown>): Promise<void> => {
  await prisma.$executeRaw`
    UPDATE "tenants"
    SET "settings" = jsonb_set(COALESCE("settings", '{}'::jsonb), '{outreach}', ${JSON.stringify(stored)}::jsonb, true),
        "updatedAt" = NOW()
    WHERE "id" = ${tenantId}
  `;
};

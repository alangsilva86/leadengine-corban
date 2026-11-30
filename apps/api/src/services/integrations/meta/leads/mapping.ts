import { toCanonicalPhoneDigits } from '../../../outreach/phone-hash';

/**
 * Mapeamento das perguntas de um formulário de Lead Ads para campos do CRM (docs/meta-channels.md § 5.2).
 *
 * Módulo puro (sem banco, sem rede): auto-mapeamento das perguntas, normalização das respostas (telefone E.164,
 * CPF com dígitos verificadores, e-mail, data de nascimento) e aplicação do mapeamento a um lead da Meta.
 *
 *   'auto'       chave/tipo padrão da Meta (full_name, PHONE, DOB, ID_CPF…): destino certo, selo "Automático";
 *   'suggested'  heurística pelo texto da pergunta (CPF, benefício, nascimento…) ou nenhuma: selo "Sugerido";
 *   'manual'     escolhido por quem configurou o formulário.
 *
 * Nada é descartado: pergunta sem destino ('ignore') continua em `metaLeadAds.answers` ("Respostas do formulário").
 */

export const CONTACT_TARGETS = [
  'contact.fullName',
  'contact.firstName',
  'contact.lastName',
  'contact.phone',
  'contact.email',
  'contact.document',
  'contact.birthDate',
  'contact.city',
  'contact.state',
] as const;

export const KNOWN_CUSTOM_TARGETS = ['custom.benefitNumber', 'custom.employer', 'custom.agreement'] as const;

export type ContactFieldTarget = (typeof CONTACT_TARGETS)[number];
export type CrmFieldTarget = ContactFieldTarget | (typeof KNOWN_CUSTOM_TARGETS)[number] | `custom.${string}` | 'ignore';
export type FieldMappingOrigin = 'auto' | 'suggested' | 'manual';
export type FieldMappingEntry = { target: CrmFieldTarget; origin: FieldMappingOrigin };
export type FieldMapping = Record<string, FieldMappingEntry>;

export type LeadFormQuestion = { key: string; label: string; type: string; options?: Array<{ key?: string; value?: string }> };

/** `custom.<nome>`: letras, números e "_" (o web gera `custom.<chave_da_pergunta>`). */
export const CUSTOM_TARGET_PATTERN = /^custom\.[A-Za-z0-9_]{1,60}$/;

const CONTACT_TARGET_SET = new Set<string>(CONTACT_TARGETS);

export const isContactTarget = (target: string): target is ContactFieldTarget => CONTACT_TARGET_SET.has(target);

export const isValidTarget = (target: string): target is CrmFieldTarget =>
  target === 'ignore' || CONTACT_TARGET_SET.has(target) || CUSTOM_TARGET_PATTERN.test(target);

/* ------------------------------------------------------------------------------------------------
 * Auto-mapeamento
 * ---------------------------------------------------------------------------------------------- */

/** Tipos de pergunta padrão da Meta (LeadGenQuestion.type). */
const AUTO_BY_TYPE: Record<string, CrmFieldTarget> = {
  FULL_NAME: 'contact.fullName',
  FIRST_NAME: 'contact.firstName',
  LAST_NAME: 'contact.lastName',
  EMAIL: 'contact.email',
  PHONE: 'contact.phone',
  USER_PROVIDED_PHONE_NUMBER: 'contact.phone',
  DOB: 'contact.birthDate',
  DATE_OF_BIRTH: 'contact.birthDate',
  CITY: 'contact.city',
  STATE: 'contact.state',
  PROVINCE: 'contact.state',
  ID_CPF: 'contact.document',
  NATIONAL_ID: 'contact.document',
  ZIP: 'custom.zipCode',
  POST_CODE: 'custom.zipCode',
  STREET_ADDRESS: 'custom.address',
  COMPANY_NAME: 'custom.employer',
  JOB_TITLE: 'custom.jobTitle',
  WORK_EMAIL: 'custom.workEmail',
  WORK_PHONE_NUMBER: 'custom.workPhone',
  GENDER: 'custom.gender',
  MARITIAL_STATUS: 'custom.maritalStatus',
  MARITAL_STATUS: 'custom.maritalStatus',
};

/**
 * Chaves padrão (`key`) das perguntas pré-preenchidas da Meta. Pergunta personalizada "CPF" também pode ter a chave
 * `cpf`, mas é texto livre: fica com a heurística (selo "Sugerido").
 */
const AUTO_BY_KEY: Record<string, CrmFieldTarget> = {
  full_name: 'contact.fullName',
  first_name: 'contact.firstName',
  last_name: 'contact.lastName',
  email: 'contact.email',
  phone_number: 'contact.phone',
  date_of_birth: 'contact.birthDate',
  city: 'contact.city',
  state: 'contact.state',
  province: 'contact.state',
  id_cpf: 'contact.document',
  national_id: 'contact.document',
  zip: 'custom.zipCode',
  zip_code: 'custom.zipCode',
  post_code: 'custom.zipCode',
  street_address: 'custom.address',
  company_name: 'custom.employer',
  job_title: 'custom.jobTitle',
  work_email: 'custom.workEmail',
  work_phone_number: 'custom.workPhone',
  gender: 'custom.gender',
};

/** Texto da pergunta sem acento, minúsculo, com espaços simples. */
export const normalizeLabel = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Heurísticas pelo texto da pergunta, em ordem. `beneficio` (e não só `benef`) para não sugerir "número do
 * benefício" numa pergunta "Você é beneficiário do INSS?".
 */
const LABEL_HEURISTICS: Array<[RegExp, CrmFieldTarget]> = [
  [/\bcpf\b/, 'contact.document'],
  [/\bnb\b|beneficio|numero do beneficio/, 'custom.benefitNumber'],
  [/nasc/, 'contact.birthDate'],
  [/whats|celular|telefone/, 'contact.phone'],
  [/convenio|orgao/, 'custom.agreement'],
  [/empregador|empresa onde/, 'custom.employer'],
];

const autoTargetFor = (question: LeadFormQuestion): CrmFieldTarget | null =>
  AUTO_BY_TYPE[(question.type ?? '').toUpperCase()] ?? AUTO_BY_KEY[(question.key ?? '').toLowerCase()] ?? null;

const suggestedTargetFor = (question: LeadFormQuestion): CrmFieldTarget | null => {
  const text = normalizeLabel(`${question.label ?? ''}`) || normalizeLabel(question.key ?? '');
  for (const [pattern, target] of LABEL_HEURISTICS) {
    if (pattern.test(text)) return target;
  }
  return null;
};

/**
 * Mapeamento sugerido para as perguntas. Um destino `contact.*` vai para uma pergunta só: os tipos padrão da Meta
 * têm prioridade (primeira passada) e, entre as heurísticas, vence a primeira pergunta; as demais ficam 'ignore'.
 */
export const suggestFieldMapping = (questions: readonly LeadFormQuestion[]): FieldMapping => {
  const mapping: FieldMapping = {};
  const taken = new Set<string>();
  const claim = (target: CrmFieldTarget): boolean => {
    if (!isContactTarget(target)) return true;
    if (taken.has(target)) return false;
    taken.add(target);
    return true;
  };

  for (const question of questions) {
    const target = autoTargetFor(question);
    if (target && claim(target)) mapping[question.key] = { target, origin: 'auto' };
  }
  for (const question of questions) {
    if (mapping[question.key]) continue;
    const target = suggestedTargetFor(question);
    mapping[question.key] = target && claim(target) ? { target, origin: 'suggested' } : { target: 'ignore', origin: 'suggested' };
  }
  return mapping;
};

/**
 * Mapeamento que a sugestão completa sem sobrescrever o que já foi escolhido: perguntas que já têm destino ficam
 * como estão; as novas (formulário editado na Meta) recebem a sugestão.
 */
export const completeFieldMapping = (questions: readonly LeadFormQuestion[], current: FieldMapping): FieldMapping => {
  const suggestion = suggestFieldMapping(questions);
  const merged: FieldMapping = {};
  const taken = new Set(
    Object.values(current)
      .map((entry) => entry.target)
      .filter((target) => isContactTarget(target))
  );
  for (const question of questions) {
    const existing = current[question.key];
    if (existing) {
      merged[question.key] = existing;
      continue;
    }
    const suggested = suggestion[question.key] ?? { target: 'ignore', origin: 'suggested' };
    if (isContactTarget(suggested.target) && taken.has(suggested.target)) {
      merged[question.key] = { target: 'ignore', origin: 'suggested' };
    } else {
      if (isContactTarget(suggested.target)) taken.add(suggested.target);
      merged[question.key] = suggested;
    }
  }
  return merged;
};

/** Lê o JSON gravado em `MetaLeadForm.fieldMapping`, descartando entradas malformadas. */
export const parseFieldMapping = (raw: unknown): FieldMapping => {
  const mapping: FieldMapping = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return mapping;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const { target, origin } = value as { target?: unknown; origin?: unknown };
    if (typeof target !== 'string' || !isValidTarget(target)) continue;
    mapping[key] = {
      target,
      origin: origin === 'auto' || origin === 'suggested' || origin === 'manual' ? origin : 'manual',
    };
  }
  return mapping;
};

/** Lê `MetaLeadForm.questions`. */
export const parseQuestions = (raw: unknown): LeadFormQuestion[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item.key === 'string' && item.key.length > 0)
    .map((item): LeadFormQuestion => {
      const question: LeadFormQuestion = {
        key: item.key as string,
        label: typeof item.label === 'string' && item.label.trim() ? item.label : (item.key as string),
        type: typeof item.type === 'string' ? item.type : 'CUSTOM',
      };
      if (Array.isArray(item.options)) question.options = item.options as NonNullable<LeadFormQuestion['options']>;
      return question;
    });
};

/* ------------------------------------------------------------------------------------------------
 * Normalização
 * ---------------------------------------------------------------------------------------------- */

export const onlyDigits = (value: string): string => value.replace(/\D+/g, '');

/** CPF válido: 11 dígitos, não repetidos, com os dois dígitos verificadores certos. */
export const isValidCpf = (raw: string | null | undefined): boolean => {
  const digits = onlyDigits(raw ?? '');
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  const check = (length: number): number => {
    let sum = 0;
    for (let index = 0; index < length; index += 1) sum += Number(digits.charAt(index)) * (length + 1 - index);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return check(9) === Number(digits.charAt(9)) && check(10) === Number(digits.charAt(10));
};

export const formatCpf = (digits: string): string =>
  `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9, 11)}`;

/**
 * Telefone em E.164 pela mesma canonização da lista de supressão (services/outreach/phone-hash.ts): sem DDI, 10–11
 * dígitos viram +55; celular antigo ganha o nono dígito; "0" de tronco/operadora sai. `null` quando ilegível.
 */
export const normalizeLeadPhone = (raw: string | null | undefined): { e164: string; digits: string } | null => {
  const digits = toCanonicalPhoneDigits(raw);
  return digits ? { e164: `+${digits}`, digits } : null;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normalizeLeadEmail = (raw: string | null | undefined): string | null => {
  const value = (raw ?? '').trim().toLowerCase();
  return value.length > 0 && value.length <= 254 && EMAIL_PATTERN.test(value) ? value : null;
};

const toUtcDate = (year: number, month: number, day: number): Date | null => {
  if (!Number.isInteger(year) || year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
};

/**
 * Data de nascimento como a Meta devolve: ISO (AAAA-MM-DD) ou com barras. Com barras, o que for > 12 decide a ordem;
 * no empate, formulário em inglês dos EUA (`en_US`) lê MM/DD/AAAA e os demais DD/MM/AAAA.
 */
export const parseBirthDate = (raw: string | null | undefined, locale?: string | null): Date | null => {
  const value = (raw ?? '').trim();
  const iso = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return toUtcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const slashed = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!slashed) return null;
  const first = Number(slashed[1]);
  const second = Number(slashed[2]);
  const year = Number(slashed[3]);
  const monthFirst = first > 12 ? false : second > 12 ? true : (locale ?? '').toLowerCase() === 'en_us';
  return monthFirst ? toUtcDate(year, first, second) : toUtcDate(year, second, first);
};

const cleanText = (value: string, max = 200): string => value.replace(/\s+/g, ' ').trim().slice(0, max);

/* ------------------------------------------------------------------------------------------------
 * Aplicação do mapeamento a um lead
 * ---------------------------------------------------------------------------------------------- */

export type GraphFieldData = Array<{ name?: string; values?: unknown[] }>;

export type LeadAnswer = { key: string; label: string; value: string };

export type MappedLead = {
  fullName: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: { e164: string; digits: string } | null;
  email: string | null;
  /** CPF válido (só dígitos). */
  cpf: string | null;
  /** CPF informado mas inválido (só dígitos ou texto como veio). Não entra na deduplicação. */
  invalidCpf: string | null;
  birthDate: Date | null;
  city: string | null;
  state: string | null;
  /** Campos personalizados do lead (`custom.*`). */
  leadCustom: Record<string, string>;
  /** Respostas que não puderam ser usadas como vieram (telefone/e-mail ilegível): ficam no contato para revisão. */
  rawLeftovers: Record<string, string>;
  /** Todas as respostas, mapeadas ou não. */
  answers: LeadAnswer[];
};

const answerValue = (values: unknown[] | undefined): string =>
  (values ?? [])
    .filter((value) => value !== null && value !== undefined)
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0)
    .join(', ');

export const applyFieldMapping = ({
  fieldData,
  questions,
  mapping,
  locale,
}: {
  fieldData: GraphFieldData;
  questions: readonly LeadFormQuestion[];
  mapping: FieldMapping;
  locale?: string | null;
}): MappedLead => {
  const labels = new Map(questions.map((question) => [question.key, question.label]));
  const result: MappedLead = {
    fullName: null,
    firstName: null,
    lastName: null,
    phone: null,
    email: null,
    cpf: null,
    invalidCpf: null,
    birthDate: null,
    city: null,
    state: null,
    leadCustom: {},
    rawLeftovers: {},
    answers: [],
  };

  for (const field of fieldData ?? []) {
    const key = typeof field?.name === 'string' ? field.name : '';
    if (!key) continue;
    const value = answerValue(field.values);
    result.answers.push({ key, label: labels.get(key) ?? key, value });
    if (!value) continue;

    const target = mapping[key]?.target ?? 'ignore';
    switch (target) {
      case 'ignore':
        break;
      case 'contact.fullName':
        result.fullName ??= cleanText(value);
        break;
      case 'contact.firstName':
        result.firstName ??= cleanText(value, 100);
        break;
      case 'contact.lastName':
        result.lastName ??= cleanText(value, 100);
        break;
      case 'contact.phone': {
        const phone = normalizeLeadPhone(value);
        if (phone) result.phone ??= phone;
        else result.rawLeftovers.telefoneInformado ??= cleanText(value, 40);
        break;
      }
      case 'contact.email': {
        const email = normalizeLeadEmail(value);
        if (email) result.email ??= email;
        else result.rawLeftovers.emailInformado ??= cleanText(value, 254);
        break;
      }
      case 'contact.document': {
        if (isValidCpf(value)) result.cpf ??= onlyDigits(value);
        else result.invalidCpf ??= cleanText(onlyDigits(value) || value, 40);
        break;
      }
      case 'contact.birthDate': {
        const date = parseBirthDate(value, locale);
        if (date) result.birthDate ??= date;
        else result.rawLeftovers.nascimentoInformado ??= cleanText(value, 40);
        break;
      }
      case 'contact.city':
        result.city ??= cleanText(value, 100);
        break;
      case 'contact.state':
        result.state ??= cleanText(value, 60);
        break;
      default:
        if (target.startsWith('custom.')) {
          const name = target.slice('custom.'.length);
          result.leadCustom[name] ??= cleanText(value, 500);
        }
    }
  }

  // Nome só em partes: monta o nome completo.
  if (!result.fullName) {
    const composed = [result.firstName, result.lastName].filter(Boolean).join(' ');
    result.fullName = composed ? cleanText(composed) : null;
  }
  return result;
};

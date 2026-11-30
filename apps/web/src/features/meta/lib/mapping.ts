import type { CrmFieldTarget, FieldMapping, FieldMappingOrigin, MetaLeadFormView } from '../types';

export type TargetOption = { value: CrmFieldTarget; label: string; group: 'contact' | 'lead' | 'other' };

export const TARGET_OPTIONS: TargetOption[] = [
  { value: 'contact.fullName', label: 'Nome completo', group: 'contact' },
  { value: 'contact.firstName', label: 'Primeiro nome', group: 'contact' },
  { value: 'contact.lastName', label: 'Sobrenome', group: 'contact' },
  { value: 'contact.phone', label: 'Telefone', group: 'contact' },
  { value: 'contact.email', label: 'E-mail', group: 'contact' },
  { value: 'contact.document', label: 'CPF', group: 'contact' },
  { value: 'contact.birthDate', label: 'Data de nascimento', group: 'contact' },
  { value: 'contact.city', label: 'Cidade', group: 'contact' },
  { value: 'contact.state', label: 'Estado', group: 'contact' },
  { value: 'custom.benefitNumber', label: 'Número do benefício', group: 'lead' },
  { value: 'custom.employer', label: 'Empregador', group: 'lead' },
  { value: 'custom.agreement', label: 'Convênio', group: 'lead' },
];

export const IGNORE_TARGET: CrmFieldTarget = 'ignore';
/** Valor do seletor para "campo personalizado com o nome da pergunta". */
export const CUSTOM_TARGET_OPTION = '__custom__';

const KNOWN_TARGETS = new Set<string>(TARGET_OPTIONS.map((option) => option.value));

export const isCustomFreeTarget = (target: string) => target.startsWith('custom.') && !KNOWN_TARGETS.has(target);

/** `custom.<chave>` a partir da chave da pergunta (letras, números e _). */
export const customTargetFor = (questionKey: string): CrmFieldTarget => {
  const slug =
    questionKey
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase() || 'campo';
  return `custom.${slug}`;
};

export const targetLabel = (target: CrmFieldTarget | string | null | undefined): string => {
  if (!target || target === IGNORE_TARGET) return 'Só nas respostas do formulário';
  const known = TARGET_OPTIONS.find((option) => option.value === target);
  if (known) return known.label;
  if (target.startsWith('custom.')) return `Campo personalizado: ${target.slice('custom.'.length)}`;
  return target;
};

export type MappingBadge = { label: 'Automático' | 'Sugerido' | 'Revisar'; tone: 'success' | 'info' | 'warning' } | null;

/** Selo ao lado de cada pergunta. `Revisar` vence: destino repetido ou pergunta sem escolha. */
export const mappingBadge = (
  entry: { target: CrmFieldTarget; origin: FieldMappingOrigin } | undefined,
  { conflict = false }: { conflict?: boolean } = {},
): MappingBadge => {
  if (!entry || conflict) return { label: 'Revisar', tone: 'warning' };
  if (entry.origin === 'auto') return { label: 'Automático', tone: 'success' };
  if (entry.origin === 'suggested') return { label: 'Sugerido', tone: 'info' };
  return null;
};

/** Mapeamento atual completado pela sugestão da API (o que o usuário já escolheu nunca é sobrescrito). */
export const mergeMapping = (
  questions: MetaLeadFormView['questions'],
  current: FieldMapping | null | undefined,
  suggestion: FieldMapping | null | undefined,
): FieldMapping => {
  const merged: FieldMapping = {};
  for (const question of questions) {
    const existing = current?.[question.key];
    const suggested = suggestion?.[question.key];
    if (existing) merged[question.key] = existing;
    else if (suggested) merged[question.key] = suggested;
  }
  return merged;
};

export type MappingValidation = {
  missingName: boolean;
  missingPhone: boolean;
  /** Destinos `contact.*` usados por mais de uma pergunta → chaves das perguntas em conflito. */
  duplicates: Record<string, string[]>;
  conflictKeys: Set<string>;
  /** Pode ligar o formulário? */
  canEnable: boolean;
  /** Pode salvar? (destinos repetidos impedem; faltar Nome/Telefone só impede ligar). */
  canSave: boolean;
  messages: string[];
};

export const validateMapping = (mapping: FieldMapping, questions: MetaLeadFormView['questions']): MappingValidation => {
  const keys = new Set(questions.map((question) => question.key));
  const byTarget = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(mapping)) {
    if (!keys.has(key) || !entry?.target || entry.target === IGNORE_TARGET) continue;
    byTarget.set(entry.target, [...(byTarget.get(entry.target) ?? []), key]);
  }
  const has = (target: string) => byTarget.has(target);
  const missingName = !has('contact.fullName') && !has('contact.firstName');
  const missingPhone = !has('contact.phone');

  const duplicates: Record<string, string[]> = {};
  const conflictKeys = new Set<string>();
  for (const [target, questionKeys] of byTarget) {
    if (target.startsWith('contact.') && questionKeys.length > 1) {
      duplicates[target] = questionKeys;
      questionKeys.forEach((key) => conflictKeys.add(key));
    }
  }

  const messages: string[] = [];
  if (missingName && missingPhone) messages.push('Escolha qual pergunta é o Nome e qual é o Telefone.');
  else if (missingName) messages.push('Escolha qual pergunta é o Nome.');
  else if (missingPhone) messages.push('Escolha qual pergunta é o Telefone.');
  for (const target of Object.keys(duplicates)) {
    messages.push(`Mais de uma pergunta está indo para ${targetLabel(target)}. Deixe só uma.`);
  }

  const hasDuplicates = Object.keys(duplicates).length > 0;
  return {
    missingName,
    missingPhone,
    duplicates,
    conflictKeys,
    canEnable: !missingName && !missingPhone && !hasDuplicates,
    canSave: !hasDuplicates,
    messages,
  };
};

/** Pergunta → destino escolhido no seletor (origem passa a `manual`). */
export const applyTargetChoice = (
  mapping: FieldMapping,
  questionKey: string,
  choice: string,
): FieldMapping => {
  const target: CrmFieldTarget = choice === CUSTOM_TARGET_OPTION ? customTargetFor(questionKey) : (choice as CrmFieldTarget);
  return { ...mapping, [questionKey]: { target, origin: 'manual' } };
};

export const selectValueFor = (target: CrmFieldTarget | undefined) => {
  if (!target) return '';
  if (isCustomFreeTarget(target)) return CUSTOM_TARGET_OPTION;
  return target;
};

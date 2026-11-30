import { checkFirstMessage } from './firstMessageCompliance.js';
import { cleanCnpj, isValidCnpj, maskCnpj } from './cnpj.js';

/**
 * Configurações da Proteção do WhatsApp (`tenants.settings.outreach`) ↔ formulário da aba.
 * Limites só podem ficar MAIS rígidos que o padrão; campos em branco = padrão do sistema.
 */

export const DEFAULT_FIRST_MESSAGE_TEMPLATE =
  'Olá{{nome}}, aqui é {{agente}}, da {{empresa}} (CNPJ {{cnpj}}), correspondente bancário do {{banco}}. Estou falando com você porque {{motivo}}. Recebemos seu contato por {{origem}}. Se não quiser receber nossas mensagens, responda SAIR.';

export const DEFAULT_OPT_OUT_CONFIRMATION =
  'Pronto! Você não vai mais receber mensagens nossas por aqui. Se mudar de ideia, é só nos escrever.';

export const DEFAULT_CONTACT_HOURS = Object.freeze({ weekdays: ['09:00', '18:00'], saturday: ['09:00', '13:00'] });

export const TEMPLATE_PLACEHOLDERS = Object.freeze([
  { key: 'nome', label: 'Nome do contato', sample: ' Maria' },
  { key: 'agente', label: 'Seu nome', sample: 'Ana' },
  { key: 'empresa', label: 'Empresa', sample: null },
  { key: 'cnpj', label: 'CNPJ', sample: null },
  { key: 'banco', label: 'Banco parceiro', sample: null },
  { key: 'motivo', label: 'Motivo (o atendente preenche)', sample: 'você pediu uma simulação no nosso site' },
  { key: 'origem', label: 'Origem do contato', sample: 'formulário do site' },
]);

export const BRAZIL_TIMEZONES = Object.freeze([
  { value: 'America/Sao_Paulo', label: 'Brasília (SP, RJ, MG, Sul, GO, DF, BA, NE)' },
  { value: 'America/Manaus', label: 'Amazonas (AM)' },
  { value: 'America/Cuiaba', label: 'Mato Grosso (MT)' },
  { value: 'America/Campo_Grande', label: 'Mato Grosso do Sul (MS)' },
  { value: 'America/Porto_Velho', label: 'Rondônia (RO)' },
  { value: 'America/Boa_Vista', label: 'Roraima (RR)' },
  { value: 'America/Rio_Branco', label: 'Acre (AC)' },
  { value: 'America/Belem', label: 'Pará e Amapá (PA, AP)' },
  { value: 'America/Noronha', label: 'Fernando de Noronha' },
]);

/** Limites ajustáveis. `stricter` diz para que lado o valor pode ir. */
export const LIMIT_FIELDS = Object.freeze([
  {
    key: 'dailyCap',
    label: 'Primeiros contatos por número, por dia',
    help: 'Padrão: começa em 20 e sobe 10 por semana até 80. Você pode baixar o teto.',
    defaultValue: 80,
    min: 1,
    max: 80,
    stricter: 'lower',
    unit: 'contatos',
  },
  {
    key: 'tenantDailyCap',
    label: 'Primeiros contatos da empresa, por dia',
    help: 'Padrão: 80 por dia, somando todos os números. Ter vários números não aumenta este teto; você pode baixá-lo.',
    defaultValue: 80,
    min: 1,
    max: 80,
    stricter: 'lower',
    unit: 'contatos',
  },
  {
    key: 'pacingSeconds',
    label: 'Intervalo mínimo entre primeiros contatos',
    help: 'Padrão: 90 segundos no mesmo número.',
    defaultValue: 90,
    min: 90,
    max: 3600,
    stricter: 'higher',
    unit: 'segundos',
  },
  {
    key: 'newNumberHours',
    label: 'Número novo só responde por',
    help: 'Padrão: 72 h depois da primeira conexão, sem primeiros contatos.',
    defaultValue: 72,
    min: 72,
    max: 720,
    stricter: 'higher',
    unit: 'horas',
  },
  {
    key: 'followUpHours',
    label: 'Espera antes do lembrete',
    help: 'Padrão: 72 h depois da mensagem sem resposta. Só um lembrete é permitido.',
    defaultValue: 72,
    min: 72,
    max: 720,
    stricter: 'higher',
    unit: 'horas',
  },
  {
    key: 'cooldownDays',
    label: 'Pausa depois de 2 mensagens sem resposta',
    help: 'Padrão: 90 dias sem novas mensagens para o contato.',
    defaultValue: 90,
    min: 90,
    max: 365,
    stricter: 'higher',
    unit: 'dias',
  },
]);

const str = (value, fallback = '') => (typeof value === 'string' ? value : fallback);

/** Tamanho máximo da referência do parecer jurídico (o mesmo da API). */
export const LEGAL_OPINION_REFERENCE_MAX = 300;

const strOrNull = (value) => (typeof value === 'string' && value.trim() ? value : null);

/**
 * Base legal da abordagem (legítimo interesse dos leads do Margens). `enabled` e `reference` são editáveis; quem e
 * quando ligou/desligou vêm da API e só são exibidos (nunca enviados).
 */
const legitimateInterestToForm = (source) => {
  const value = source && typeof source === 'object' ? source : {};
  return {
    enabled: value.enabled === true,
    reference: str(value.reference),
    enabledAt: strOrNull(value.enabledAt),
    enabledByName: strOrNull(value.enabledByName),
    disabledAt: strOrNull(value.disabledAt),
    disabledByName: strOrNull(value.disabledByName),
  };
};

const pair = (value, fallback) =>
  Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === 'string') ? [...value] : [...fallback];

/** Converte a resposta da API no estado do formulário. */
export const settingsToForm = (settings) => {
  const source = settings && typeof settings === 'object' ? settings : {};
  const identity = source.identity ?? {};
  const hours = source.contactHours ?? {};
  const limits = source.limits && typeof source.limits === 'object' ? source.limits : {};
  return {
    enabled: source.enabled === true,
    identity: {
      companyName: str(identity.companyName),
      cnpj: maskCnpj(str(identity.cnpj)),
      partnerBank: str(identity.partnerBank),
    },
    timezone: str(source.timezone, 'America/Sao_Paulo') || 'America/Sao_Paulo',
    contactHours: {
      weekdays: pair(hours.weekdays, DEFAULT_CONTACT_HOURS.weekdays),
      // `null` = sem envios aos sábados (a API aceita).
      saturday: hours.saturday === null ? null : pair(hours.saturday, DEFAULT_CONTACT_HOURS.saturday),
    },
    extraClosedDates: Array.isArray(source.extraClosedDates)
      ? source.extraClosedDates.filter((item) => typeof item === 'string').map((item) => item.slice(0, 10))
      : [],
    optOutConfirmation: str(source.optOutConfirmation) || DEFAULT_OPT_OUT_CONFIRMATION,
    firstMessageTemplate: str(source.firstMessageTemplate) || DEFAULT_FIRST_MESSAGE_TEMPLATE,
    // A API devolve os limites efetivos (com os padrões preenchidos): igual ao padrão = campo em branco.
    limits: Object.fromEntries(
      LIMIT_FIELDS.map((field) => [
        field.key,
        typeof limits[field.key] === 'number' && limits[field.key] !== field.defaultValue ? String(limits[field.key]) : '',
      ]),
    ),
    // Chaves de limites que a aba não edita: preservadas ao salvar.
    extraLimits: Object.fromEntries(
      Object.entries(limits).filter(([key]) => !LIMIT_FIELDS.some((field) => field.key === key)),
    ),
    legitimateInterest: legitimateInterestToForm(source.legalBasis?.legitimateInterest),
  };
};

const toMinutes = (value) => {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value ?? ''));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

/** Modelo com os campos trocados por exemplos (prévia na aba). */
export const renderTemplateSample = (template, identity) => {
  const values = {
    empresa: identity?.companyName?.trim() || 'Sua Empresa',
    cnpj: identity?.cnpj?.trim() || '00.000.000/0001-00',
    banco: identity?.partnerBank?.trim() || 'Banco Parceiro',
  };
  return String(template ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => {
    const placeholder = TEMPLATE_PLACEHOLDERS.find((item) => item.key === key);
    if (!placeholder) return match;
    return values[key] ?? placeholder.sample ?? match;
  });
};

/** Conferência do modelo com a mesma regra da primeira mensagem. */
export const checkTemplate = (template, identity) =>
  checkFirstMessage(renderTemplateSample(template, identity), {
    companyName: identity?.companyName?.trim() || 'Sua Empresa',
  });

/** Erros por campo; `enabled` exige identificação completa e modelo válido. */
export const validateSettingsForm = (form) => {
  const errors = {};
  const identity = form.identity ?? {};
  const cnpjFilled = cleanCnpj(identity.cnpj).length > 0;
  if (cnpjFilled && !isValidCnpj(identity.cnpj)) {
    errors['identity.cnpj'] = 'CNPJ inválido. Confira os números.';
  }
  if (form.enabled) {
    if (!identity.companyName?.trim()) errors['identity.companyName'] = 'Informe o nome da empresa para ativar.';
    if (!cnpjFilled) errors['identity.cnpj'] = 'Informe o CNPJ para ativar.';
    if (!identity.partnerBank?.trim()) errors['identity.partnerBank'] = 'Informe o banco parceiro para ativar.';
  }

  const checkRange = (key, [start, end], [minStart, maxEnd]) => {
    const startMin = toMinutes(start);
    const endMin = toMinutes(end);
    if (startMin === null || endMin === null) {
      errors[key] = 'Use o formato 00:00.';
    } else if (startMin < toMinutes(minStart) || endMin > toMinutes(maxEnd)) {
      errors[key] = `Fique entre ${minStart} e ${maxEnd}.`;
    } else if (endMin <= startMin) {
      errors[key] = 'O fim precisa ser depois do início.';
    }
  };
  checkRange('contactHours.weekdays', form.contactHours.weekdays, DEFAULT_CONTACT_HOURS.weekdays);
  if (form.contactHours.saturday) {
    checkRange('contactHours.saturday', form.contactHours.saturday, DEFAULT_CONTACT_HOURS.saturday);
  }

  if (!form.optOutConfirmation?.trim()) {
    errors.optOutConfirmation = 'Escreva a confirmação enviada a quem pede para sair.';
  }
  const template = checkTemplate(form.firstMessageTemplate, identity);
  if (!form.firstMessageTemplate?.trim()) {
    errors.firstMessageTemplate = 'Escreva o modelo da primeira mensagem.';
  } else if (!template.items.find((item) => item.id === 'opt-out')?.ok || !template.items.find((item) => item.id === 'no-links')?.ok) {
    errors.firstMessageTemplate = 'O modelo precisa ter a instrução SAIR e não pode ter links.';
  } else if (!/\{\{\s*empresa\s*\}\}/.test(form.firstMessageTemplate) && !template.items.find((item) => item.id === 'identity')?.ok) {
    errors.firstMessageTemplate = 'Inclua {{empresa}} para identificar a empresa.';
  }

  for (const field of LIMIT_FIELDS) {
    const raw = String(form.limits?.[field.key] ?? '').trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < field.min || value > field.max) {
      errors[`limits.${field.key}`] =
        field.stricter === 'lower'
          ? `Use um número entre ${field.min} e ${field.max}.`
          : `Use no mínimo ${field.min} (o padrão) e no máximo ${field.max}.`;
    }
  }

  const legitimateInterest = form.legitimateInterest ?? {};
  const reference = String(legitimateInterest.reference ?? '').trim();
  if (legitimateInterest.enabled && !reference) {
    errors['legalBasis.legitimateInterest.reference'] = 'Informe a referência do parecer jurídico para ligar.';
  } else if (reference.length > LEGAL_OPINION_REFERENCE_MAX) {
    errors['legalBasis.legitimateInterest.reference'] = `Use no máximo ${LEGAL_OPINION_REFERENCE_MAX} caracteres.`;
  }
  return errors;
};

/** Corpo de PUT /api/outreach/settings. */
export const formToSettings = (form) => {
  const limits = { ...(form.extraLimits ?? {}) };
  // Em branco = padrão. Mandamos o padrão explicitamente porque o PUT mescla os limites com os salvos:
  // omitir a chave manteria um valor mais rígido antigo.
  for (const field of LIMIT_FIELDS) {
    const raw = String(form.limits?.[field.key] ?? '').trim();
    limits[field.key] = raw ? Number(raw) : field.defaultValue;
  }
  return {
    enabled: Boolean(form.enabled),
    identity: {
      companyName: form.identity.companyName.trim(),
      // Formatado ("00.000.000/0000-00"): é o que aparece em {{cnpj}} na mensagem ao cliente.
      cnpj: maskCnpj(form.identity.cnpj),
      partnerBank: form.identity.partnerBank.trim(),
    },
    timezone: form.timezone,
    contactHours: {
      weekdays: [...form.contactHours.weekdays],
      saturday: form.contactHours.saturday ? [...form.contactHours.saturday] : null,
    },
    extraClosedDates: [...form.extraClosedDates].sort(),
    optOutConfirmation: form.optOutConfirmation.trim(),
    firstMessageTemplate: form.firstMessageTemplate.trim(),
    limits,
    // Só o que o administrador edita; quem/quando ligou é gravado pela API.
    legalBasis: {
      legitimateInterest: {
        enabled: Boolean(form.legitimateInterest?.enabled),
        reference: String(form.legitimateInterest?.reference ?? '').trim() || null,
      },
    },
  };
};

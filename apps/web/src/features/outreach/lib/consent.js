/**
 * Registro de consentimento (LGPD) e regras do INSS (IN 138, art. 35) para o primeiro contato.
 * Funções puras: validam o formulário e montam os corpos de POST /api/contacts/:id/consents e
 * PATCH /api/contacts/:id.
 */

export const INSS_WAIT_DAYS = 180;

export const CONSENT_SOURCE_TYPES = Object.freeze([
  {
    value: 'DIRECT',
    label: 'Direto',
    hint: 'A pessoa autorizou a sua empresa (site, ligação, loja, indicação própria).',
  },
  {
    value: 'PARTNER',
    label: 'Parceiro',
    hint: 'Outra empresa coletou a autorização e repassou o contato.',
  },
]);

export const EMPTY_CONSENT = Object.freeze({
  sourceType: 'DIRECT',
  source: '',
  collectedAt: '',
  consentText: '',
  evidenceUrl: '',
});

export const EMPTY_INSS = Object.freeze({
  isBeneficiary: '',
  grantedAt: '',
});

const pad = (value) => String(value).padStart(2, '0');

/** "2026-11-25" (data local) — valor de `<input type="date">`. */
export const toDateInputValue = (date) => {
  const value = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(value.getTime())) return '';
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
};

/** Converte "AAAA-MM-DD" em Date ao meio-dia local (evita a data "voltar um dia" ao virar UTC). */
export const parseDateInput = (value) => {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day] = match.map(Number);
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
};

/**
 * ISO para a API. Dias passados vão ao meio-dia local (não "voltam um dia" em UTC). O dia de hoje vira
 * "agora": a API recusa `collectedAt` mais de 5 min no futuro (o meio-dia ainda é futuro de manhã) e, ao
 * desfazer um "SAIR", exige autorização posterior ao pedido — que pode ter sido hoje à tarde.
 */
export const dateInputToIso = (value, now = new Date()) => {
  const date = parseDateInput(value);
  if (!date) return null;
  const isToday =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return (isToday || date.getTime() > now.getTime() ? now : date).toISOString();
};

const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

const isFutureDay = (date, now) => startOfDay(date).getTime() > startOfDay(now).getTime();

export const formatDateBR = (date) =>
  date instanceof Date && Number.isFinite(date.getTime())
    ? `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`
    : '';

/** Primeiro dia em que o beneficiário pode ser contatado (DDB + 180 dias). */
export const inssAllowedFrom = (grantedAt) => {
  const date = grantedAt instanceof Date ? grantedAt : parseDateInput(grantedAt) ?? (grantedAt ? new Date(grantedAt) : null);
  if (!date || !Number.isFinite(date.getTime())) return null;
  const allowed = new Date(date.getTime());
  allowed.setDate(allowed.getDate() + INSS_WAIT_DAYS);
  return allowed;
};

const isHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

/** Erros por campo do consentimento (vazio = válido). */
export const validateConsent = (consent, { now = new Date() } = {}) => {
  const errors = {};
  const value = consent ?? {};
  if (!CONSENT_SOURCE_TYPES.some((item) => item.value === value.sourceType)) {
    errors.sourceType = 'Escolha a origem do contato.';
  }
  if (!String(value.source ?? '').trim()) {
    errors.source = 'Conte onde o contato foi obtido.';
  }
  const collected = parseDateInput(value.collectedAt);
  if (!collected) {
    errors.collectedAt = 'Informe a data da autorização.';
  } else if (isFutureDay(collected, now)) {
    errors.collectedAt = 'A data da autorização não pode ser no futuro.';
  }
  if (!String(value.consentText ?? '').trim()) {
    errors.consentText = 'Registre o que a pessoa autorizou.';
  }
  const evidence = String(value.evidenceUrl ?? '').trim();
  if (evidence && !isHttpUrl(evidence)) {
    errors.evidenceUrl = 'Use um link completo, começando com https://';
  }
  return errors;
};

/**
 * INSS: erros de preenchimento e impedimentos (regras que a API também aplica).
 * `sourceType` é a origem do consentimento que vale para o envio (novo ou já registrado).
 */
export const validateInss = (inss, { sourceType, now = new Date() } = {}) => {
  const errors = {};
  const blockers = [];
  const value = inss ?? {};
  if (value.isBeneficiary !== 'yes' && value.isBeneficiary !== 'no') {
    errors.isBeneficiary = 'Responda se o contato é beneficiário do INSS.';
    return { errors, blockers, allowedFrom: null };
  }
  if (value.isBeneficiary === 'no') {
    return { errors, blockers, allowedFrom: null };
  }
  const granted = parseDateInput(value.grantedAt);
  if (!granted) {
    errors.grantedAt = 'Informe a data de concessão do benefício (DDB).';
    return { errors, blockers, allowedFrom: null };
  }
  if (isFutureDay(granted, now)) {
    errors.grantedAt = 'A data de concessão não pode ser no futuro.';
    return { errors, blockers, allowedFrom: null };
  }
  const allowedFrom = inssAllowedFrom(granted);
  if (allowedFrom && startOfDay(now).getTime() < startOfDay(allowedFrom).getTime()) {
    blockers.push(
      `Pelas regras do INSS, este contato só pode receber a oferta a partir de ${formatDateBR(allowedFrom)} (180 dias após a concessão).`,
    );
  }
  if (sourceType && sourceType !== 'DIRECT') {
    blockers.push('Para beneficiários do INSS, a autorização precisa ter sido dada diretamente à sua empresa, não a um parceiro.');
  }
  return { errors, blockers, allowedFrom };
};

/** Corpo de POST /api/contacts/:id/consents. A base legal é sempre "Consentimento". */
export const buildConsentPayload = (consent, { acknowledgeOptOutReversal = false } = {}) => {
  const payload = {
    legalBasis: 'CONSENT',
    sourceType: consent.sourceType,
    source: String(consent.source ?? '').trim(),
    collectedAt: dateInputToIso(consent.collectedAt),
    consentText: String(consent.consentText ?? '').trim(),
  };
  const evidence = String(consent.evidenceUrl ?? '').trim();
  if (evidence) payload.evidenceUrl = evidence;
  // A API só desfaz um "SAIR" anterior com confirmação explícita do operador (e consentimento posterior a ele).
  if (acknowledgeOptOutReversal) payload.acknowledgeOptOutReversal = true;
  return payload;
};

/** Corpo de PATCH /api/contacts/:id (campos do INSS). */
export const buildInssPayload = (inss) => {
  const isInssBeneficiary = inss?.isBeneficiary === 'yes';
  return {
    isInssBeneficiary,
    inssBenefitGrantedAt: isInssBeneficiary ? dateInputToIso(inss.grantedAt) : null,
  };
};

/** Consentimento vigente que libera o primeiro contato (mesmo critério da API). */
export const isActiveConsentRecord = (record) =>
  Boolean(
    record &&
      record.legalBasis === 'CONSENT' &&
      !record.revokedAt &&
      // O aceite vale para um telefone: a API marca `false` quando ele foi dado para outro número do contato.
      record.validForCurrentPhone !== false &&
      typeof record.source === 'string' &&
      record.source.trim() &&
      record.collectedAt &&
      typeof record.consentText === 'string' &&
      record.consentText.trim(),
  );

/** Rótulo de cada base legal (LGPD art. 7º) como aparece para o atendente. */
export const LEGAL_BASIS_LABELS = Object.freeze({
  CONSENT: 'Consentimento',
  LEGITIMATE_INTEREST: 'Legítimo interesse (Margens)',
  CONTRACT: 'Contrato',
});

export const legalBasisLabel = (value) => LEGAL_BASIS_LABELS[value] ?? value ?? '—';

/**
 * Registro de legítimo interesse que a integração com o Margens gravou para o telefone principal atual
 * (mesmo critério da API: só o da integração, não revogado e do telefone atual). Só libera o primeiro contato com a
 * configuração da empresa ligada — quem decide isso é `findActiveLegitimateInterest` com `enabled`.
 */
export const isActiveLegitimateInterestRecord = (record) =>
  Boolean(
    record &&
      record.legalBasis === 'LEGITIMATE_INTEREST' &&
      record.margensLegitimateInterest === true &&
      !record.revokedAt &&
      record.validForCurrentPhone !== false,
  );

/** Registro de legítimo interesse vigente (ou null). `enabled` = configuração da empresa ligada. */
export const findActiveLegitimateInterest = (records, { enabled = false } = {}) => {
  if (!enabled || !Array.isArray(records)) return null;
  const active = records.filter(isActiveLegitimateInterestRecord);
  if (!active.length) return null;
  const time = (record) => new Date(record.createdAt ?? record.collectedAt ?? 0).getTime() || 0;
  return active.sort((a, b) => time(b) - time(a))[0];
};

/** Consentimento vigente mais recente (ou null). */
export const findActiveConsent = (records) => {
  if (!Array.isArray(records)) return null;
  const active = records.filter(isActiveConsentRecord);
  if (!active.length) return null;
  const time = (record) => new Date(record.createdAt ?? record.collectedAt ?? 0).getTime() || 0;
  return active.sort((a, b) => time(b) - time(a))[0];
};

/** Valores iniciais do INSS a partir do contato já cadastrado. */
export const inssFromContact = (contact) => {
  if (!contact || typeof contact.isInssBeneficiary !== 'boolean') return { ...EMPTY_INSS };
  if (!contact.isInssBeneficiary) return { isBeneficiary: 'no', grantedAt: '' };
  return {
    isBeneficiary: 'yes',
    grantedAt: contact.inssBenefitGrantedAt ? toDateInputValue(new Date(contact.inssBenefitGrantedAt)) : '',
  };
};

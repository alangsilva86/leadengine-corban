/**
 * Proteção do WhatsApp (outreach): textos em pt-BR para os bloqueios de política devolvidos pela API.
 *
 * Esses códigos NÃO são falhas de conexão nem devem ser repetidos automaticamente: a API recusou o envio
 * de propósito (consentimento, horário, limites, restrição do número). A interface explica o porquê em uma
 * frase curta, sem culpar quem está atendendo, e mostra quando dá para tentar de novo quando a API informa.
 *
 * Formato do erro (lib/api.js): `error.payload.error = { code, message, details }`.
 */

export const OUTREACH_ERROR_CODES = Object.freeze([
  'OUTREACH_DISABLED',
  'CONTACT_OPTED_OUT',
  'CONTACT_SUPPRESSED',
  'CONTACT_DATA_EXPIRED',
  'MISSING_LEGAL_BASIS',
  'INSS_CONTACT_RESTRICTED',
  'OUTSIDE_CONTACT_HOURS',
  'CONTACT_FOLLOW_UP_TOO_SOON',
  'CONTACT_COOLDOWN',
  'NUMBER_RESTRICTED',
  'NUMBER_TOO_NEW',
  'OUTREACH_DAILY_CAP_REACHED',
  'OUTREACH_TENANT_DAILY_CAP_REACHED',
  'OUTREACH_PACING',
  'FIRST_MESSAGE_NONCOMPLIANT',
  'OUTREACH_IDENTITY_REQUIRED',
]);

const OUTREACH_CODE_SET = new Set(OUTREACH_ERROR_CODES);

const normalizeCode = (code) => (typeof code === 'string' && code.trim() ? code.trim().toUpperCase() : null);

export const isOutreachErrorCode = (code) => {
  const normalized = normalizeCode(code);
  return Boolean(normalized && OUTREACH_CODE_SET.has(normalized));
};

/** Texto fixo de cada código (título + o porquê em uma frase). */
export const OUTREACH_ERROR_COPY = Object.freeze({
  OUTREACH_DISABLED: {
    title: 'Início de conversas desativado',
    description:
      'Por enquanto, só dá para enviar a quem escreveu nas últimas 24 h, porque a sua empresa ainda não ativou o início de conversas.',
  },
  CONTACT_OPTED_OUT: {
    title: 'Contato pediu para não receber mensagens',
    description: 'Respeitamos o pedido dele. Se ele voltar a escrever, você pode responder normalmente.',
  },
  CONTACT_SUPPRESSED: {
    title: 'Número na lista de não contato',
    description: 'Este número está numa lista de bloqueio e não pode receber mensagens da empresa.',
  },
  CONTACT_DATA_EXPIRED: {
    title: 'Telefone vencido',
    description:
      'O telefone deste contato veio do Margens e o prazo de uso venceu, então ele foi removido. Peça um novo encaminhamento ou cadastre um telefone informado pelo próprio cliente.',
  },
  MISSING_LEGAL_BASIS: {
    title: 'Falta registrar o consentimento',
    description: 'No primeiro contato, a LGPD pede o registro de como e quando a pessoa autorizou receber mensagens.',
  },
  INSS_CONTACT_RESTRICTED: {
    title: 'Contato com beneficiário do INSS restrito',
    description:
      'As regras do INSS só permitem oferecer crédito 180 dias após a concessão do benefício e com autorização dada diretamente à empresa.',
  },
  OUTSIDE_CONTACT_HOURS: {
    title: 'Fora do horário de contato',
    description: 'Mensagens que iniciam conversa só saem em horário comercial, para não incomodar o cliente.',
  },
  CONTACT_FOLLOW_UP_TOO_SOON: {
    title: 'Ainda é cedo para insistir',
    description: 'O contato não respondeu à mensagem anterior; o lembrete só pode sair 72 h depois dela.',
  },
  CONTACT_COOLDOWN: {
    title: 'Contato em pausa',
    description: 'Ele não respondeu às duas últimas mensagens, então pausamos novos envios por 90 dias.',
  },
  NUMBER_RESTRICTED: {
    title: 'Número com restrição',
    description: 'O WhatsApp restringiu este número por enquanto.',
  },
  NUMBER_TOO_NEW: {
    title: 'Número novo demais para iniciar conversas',
    description: 'Nas primeiras 72 h após conectar, o número só responde a quem escrever, para não ser restringido.',
  },
  OUTREACH_DAILY_CAP_REACHED: {
    title: 'Limite diário de primeiros contatos',
    description: 'Este número já fez todos os primeiros contatos de hoje; o limite protege o número contra restrições.',
  },
  OUTREACH_TENANT_DAILY_CAP_REACHED: {
    title: 'Limite diário de primeiros contatos da empresa',
    description:
      'A empresa já fez todos os primeiros contatos de hoje, somando todos os números; trocar de número não libera. Respostas a quem escreveu continuam liberadas.',
  },
  OUTREACH_PACING: {
    title: 'Aguarde um pouco',
    description: 'Primeiros contatos pelo mesmo número saem com um intervalo mínimo, para não parecer envio em massa.',
  },
  FIRST_MESSAGE_NONCOMPLIANT: {
    title: 'Primeira mensagem incompleta',
    description: 'A primeira mensagem precisa identificar a empresa, dizer como parar de receber (SAIR) e não pode ter links nem anexos.',
  },
  OUTREACH_IDENTITY_REQUIRED: {
    title: 'Faltam os dados da empresa',
    description: 'Para ativar, preencha nome da empresa, CNPJ e banco parceiro: eles aparecem na primeira mensagem.',
  },
});

/* ------------------------------------------------------------------------------------------------
 * Datas e durações legíveis ("seg 09:00", "1 min 20 s")
 * ---------------------------------------------------------------------------------------------- */

const toDate = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};

const toNowMs = (now) => {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
};

const pad = (value) => String(value).padStart(2, '0');

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** "45 s", "1 min 20 s", "2 min", "3 h 10 min", "2 dias". */
export const formatDuration = (ms) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${totalMinutes} min ${seconds} s` : `${totalMinutes} min`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${totalHours} h ${minutes} min` : `${totalHours} h`;
  }
  const days = Math.round(totalHours / 24);
  return days === 1 ? '1 dia' : `${days} dias`;
};

/**
 * Momento futuro em linguagem curta, no fuso do navegador:
 * "hoje 14:30", "amanhã 09:00", "seg 09:00" (até 6 dias), "23/02 14:30" (mesmo ano) ou "23/02/2027".
 */
export const formatMoment = (value, now) => {
  const date = toDate(value);
  if (!date) return null;
  const nowMs = toNowMs(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const dayDiff = Math.round((startOfDay(date) - startOfDay(new Date(nowMs))) / 86_400_000);
  if (dayDiff <= 0) return `hoje ${time}`;
  if (dayDiff === 1) return `amanhã ${time}`;
  if (dayDiff < 7) return `${WEEKDAYS[date.getDay()]} ${time}`;
  const dayMonth = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}`;
  if (date.getFullYear() === new Date(nowMs).getFullYear() && dayDiff < 60) return `${dayMonth} ${time}`;
  return `${dayMonth}/${date.getFullYear()}`;
};

/** Data curta "23/02/2027". */
export const formatShortDate = (value) => {
  const date = toDate(value);
  if (!date) return null;
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
};

/** "em 1 min 20 s" quando falta menos de 1 h; senão o momento ("amanhã 09:00"). */
const formatWait = (value, now) => {
  const date = toDate(value);
  if (!date) return null;
  const diff = date.getTime() - toNowMs(now);
  if (diff <= 0) return 'agora';
  if (diff < 60 * 60 * 1000) return `em ${formatDuration(diff)}`;
  return formatMoment(date, now);
};

/* ------------------------------------------------------------------------------------------------
 * Motivos de restrição do número (details.reason / health.paused.reason / health.hardStop.reason)
 * ---------------------------------------------------------------------------------------------- */

const RESTRICTION_REASONS = [
  {
    id: 'state-unknown',
    test: /BROKER_STATE|STATE_UNKNOWN|UNREACHABLE/,
    hardStop: false,
    title: 'Estado do número não confirmado',
    description:
      'Não conseguimos confirmar agora se o WhatsApp restringiu este número; por segurança, primeiros contatos esperam. Tente de novo em alguns minutos.',
  },
  {
    id: 'temporary-ban',
    test: /TEMPORAR|SUSPEN|\b402\b/,
    hardStop: true,
    title: 'Número suspenso temporariamente',
    description: 'O WhatsApp suspendeu este número por um tempo; nenhuma mensagem sai até a suspensão acabar.',
  },
  {
    id: 'banned',
    test: /BANNED|BANIDO|\b406\b/,
    hardStop: true,
    title: 'Número banido pelo WhatsApp',
    description: 'O WhatsApp baniu este número; ele não envia mais mensagens. Fale com o suporte do WhatsApp pelo app.',
  },
  {
    id: 'timelock',
    test: /TIME.?LOCK|REACH.?OUT|RESTRICT|\b463\b/,
    hardStop: false,
    title: 'Novas conversas limitadas pelo WhatsApp',
    description: 'O WhatsApp limitou o início de conversas por este número por um tempo. Respostas a quem escreveu continuam liberadas.',
  },
  {
    id: 'locked',
    test: /(^|_)LOCKED?($|_)|BLOQUEAD|\b403\b/,
    hardStop: true,
    title: 'Número bloqueado pelo WhatsApp',
    description: 'O WhatsApp bloqueou o acesso deste número; nenhuma mensagem sai até ele ser liberado no app.',
  },
  {
    id: 'new-chat-cap',
    test: /CAP|QUOTA|COTA|WARNING/,
    hardStop: false,
    title: 'Limite de novas conversas do WhatsApp',
    description: 'O número chegou ao limite de novas conversas do WhatsApp neste ciclo. Respostas continuam liberadas.',
  },
  {
    id: 'possible-block',
    test: /POSSIBLE|DELIVER|ENTREG|BLOCK/,
    hardStop: false,
    title: 'Primeiros contatos pausados',
    description: 'Muitas mensagens recentes não foram entregues, um sinal de bloqueios; pausamos primeiros contatos por segurança.',
  },
  {
    id: 'low-reply-rate',
    test: /REPLY|RESPOST|HEALTH|LOW/,
    hardStop: false,
    title: 'Primeiros contatos pausados',
    description: 'Poucas pessoas responderam aos primeiros contatos; pausamos novos envios para proteger o número.',
  },
];

/** Traduz o motivo técnico de uma restrição/pausa em título e frase curta. */
export const describeRestrictionReason = (reason) => {
  const raw = typeof reason === 'string' ? reason.trim() : typeof reason === 'number' ? String(reason) : '';
  const normalized = raw.toUpperCase();
  const match = normalized ? RESTRICTION_REASONS.find((entry) => entry.test.test(normalized)) : null;
  if (match) {
    return { id: match.id, hardStop: match.hardStop, title: match.title, description: match.description };
  }
  return {
    id: 'unknown',
    hardStop: false,
    title: OUTREACH_ERROR_COPY.NUMBER_RESTRICTED.title,
    description: OUTREACH_ERROR_COPY.NUMBER_RESTRICTED.description,
  };
};

const SUPPRESSION_REASON_LABELS = {
  OPT_OUT: 'o próprio contato pediu para sair',
  NAO_ME_PERTURBE: 'lista Não Me Perturbe',
  STATE_LIST: 'lista estadual de bloqueio',
  MANUAL: 'lista de bloqueio da empresa',
  INVALID_NUMBER: 'número marcado como inválido',
  COMPLAINT: 'registro após uma reclamação',
  DECEASED: 'óbito informado; o bloqueio não pode ser removido',
  // Não é entrada da lista: o contato está marcado como bloqueado no cadastro (`contacts.isBlocked`).
  CONTACT_BLOCKED: 'contato marcado como bloqueado no cadastro',
};

export const describeSuppressionReason = (reason) => {
  const normalized = normalizeCode(reason);
  return normalized ? SUPPRESSION_REASON_LABELS[normalized] ?? null : null;
};

/* ------------------------------------------------------------------------------------------------
 * FIRST_MESSAGE_NONCOMPLIANT: details.missing[]
 * ---------------------------------------------------------------------------------------------- */

const MISSING_ITEMS = [
  { test: /COMPANY|EMPRESA|IDENTI|NAME/, kind: 'add', label: 'identificação da empresa' },
  { test: /SAIR|OPT.?OUT|EXIT|UNSUB/, kind: 'add', label: 'instrução SAIR' },
  { test: /URL|LINK/, kind: 'remove', label: 'links' },
  { test: /MEDIA|ATTACH|ANEXO|FILE/, kind: 'remove', label: 'anexos' },
];

/** "Faltou: identificação da empresa, instrução SAIR · Tire: links". */
export const describeMissingItems = (missing) => {
  if (!Array.isArray(missing) || missing.length === 0) return null;
  const add = [];
  const remove = [];
  for (const item of missing) {
    const raw = typeof item === 'string' ? item : typeof item?.code === 'string' ? item.code : typeof item?.id === 'string' ? item.id : '';
    const match = MISSING_ITEMS.find((entry) => entry.test.test(raw.toUpperCase()));
    if (!match) continue;
    const target = match.kind === 'add' ? add : remove;
    if (!target.includes(match.label)) target.push(match.label);
  }
  const parts = [];
  if (add.length) parts.push(`Faltou: ${add.join(', ')}`);
  if (remove.length) parts.push(`Tire: ${remove.join(', ')}`);
  return parts.length ? parts.join(' · ') : null;
};

/* ------------------------------------------------------------------------------------------------
 * Linha de detalhe a partir de `details`
 * ---------------------------------------------------------------------------------------------- */

const asNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** OUTSIDE_CONTACT_HOURS: `details.closedReason` (motivo do fechamento no momento da tentativa). */
const CLOSED_REASON_LABELS = {
  SUNDAY: 'Domingo não tem envio',
  HOLIDAY: 'Hoje é feriado nacional',
  EXTRA_CLOSED_DATE: 'Hoje é um dia fechado pela empresa',
  SATURDAY_CLOSED: 'A empresa não inicia conversas aos sábados',
};

/** OUTREACH_IDENTITY_REQUIRED: `details.missing[]` com as chaves de `identity`. */
const IDENTITY_FIELD_LABELS = { companyName: 'nome da empresa', cnpj: 'CNPJ', partnerBank: 'banco parceiro' };

const buildDetail = (code, details, now) => {
  const d = details && typeof details === 'object' ? details : {};
  switch (code) {
    case 'OUTSIDE_CONTACT_HOURS': {
      // `nextWindowAt` é um instante (ISO/UTC) calculado no fuso do contato; mostramos no horário do navegador.
      const closed = CLOSED_REASON_LABELS[normalizeCode(d.closedReason)] ?? null;
      const moment = formatMoment(d.nextWindowAt, now);
      const parts = [closed, moment ? `Próxima janela: ${moment}` : null].filter(Boolean);
      return parts.length ? parts.join('. ') : null;
    }
    case 'OUTREACH_PACING': {
      const wait = formatWait(d.retryAt, now);
      return wait ? `Disponível de novo ${wait}` : null;
    }
    case 'CONTACT_FOLLOW_UP_TOO_SOON': {
      const moment = formatMoment(d.retryAt, now);
      return moment ? `Próximo envio permitido: ${moment}` : null;
    }
    case 'CONTACT_COOLDOWN': {
      const date = formatShortDate(d.until);
      return date ? `Pausa até ${date}` : null;
    }
    case 'NUMBER_TOO_NEW': {
      const moment = formatMoment(d.until, now);
      return moment ? `Primeiros contatos liberados: ${moment}` : null;
    }
    case 'NUMBER_RESTRICTED': {
      const moment = formatMoment(d.until, now);
      if (moment) return `Previsão de liberação: ${moment}`;
      const reason = describeRestrictionReason(d.reason);
      // Estado não confirmado: a própria descrição já diz para tentar em alguns minutos.
      if (reason.id === 'state-unknown') return null;
      // `until: null` = sem previsão (ex.: restrição do WhatsApp sem data de fim informada).
      return d.hardStop === true || reason.hardStop || ('until' in d && d.until === null) ? 'Sem previsão de liberação' : null;
    }
    case 'OUTREACH_DAILY_CAP_REACHED':
    case 'OUTREACH_TENANT_DAILY_CAP_REACHED': {
      // Os dois tetos (do número e da empresa) informam `limit`, `used` e `resetAt`.
      const limit = asNumber(d.limit);
      const used = asNumber(d.used);
      const reset = formatMoment(d.resetAt, now);
      const parts = [];
      if (limit !== null) parts.push(`${used ?? limit} de ${limit} usados hoje`);
      if (reset) parts.push(`renova ${reset}`);
      if (!parts.length) return null;
      const text = parts.join(' · ');
      return text.charAt(0).toUpperCase() + text.slice(1);
    }
    case 'FIRST_MESSAGE_NONCOMPLIANT':
      return describeMissingItems(d.missing);
    case 'CONTACT_OPTED_OUT': {
      const date = formatShortDate(d.optedOutAt);
      const reason = normalizeCode(d.reason);
      // Recusas do registro de um novo consentimento (POST /api/contacts/:id/consents).
      if (reason === 'CONSENT_PREDATES_OPT_OUT') {
        return date
          ? `A nova autorização precisa ser posterior ao pedido de saída (${date})`
          : 'A nova autorização precisa ser posterior ao pedido de saída';
      }
      if (reason === 'OPT_OUT_REVERSAL_NOT_ACKNOWLEDGED') {
        return 'Confirme que ele pediu para voltar a receber mensagens antes de registrar a nova autorização';
      }
      return date ? `Pedido de saída em ${date}` : null;
    }
    case 'OUTREACH_IDENTITY_REQUIRED': {
      const labels = (Array.isArray(d.missing) ? d.missing : [])
        .map((key) => IDENTITY_FIELD_LABELS[key] ?? null)
        .filter(Boolean);
      return labels.length ? `Faltou: ${labels.join(', ')}` : null;
    }
    case 'MISSING_LEGAL_BASIS': {
      const reason = normalizeCode(d.reason);
      // O registro de legítimo interesse do Margens também vale para um número só.
      if (reason === 'LEGITIMATE_INTEREST_FOR_ANOTHER_PHONE') {
        const last4 = typeof d.legitimateInterestPhoneLast4 === 'string' && /^\d{4}$/.test(d.legitimateInterestPhoneLast4) ? d.legitimateInterestPhoneLast4 : null;
        return last4
          ? `O lead do Margens foi encaminhado com outro telefone (final ${last4}), não com o telefone atual do contato`
          : 'O lead do Margens foi encaminhado com outro telefone, não com o telefone atual do contato';
      }
      // O aceite vale para um número: se o telefone principal mudou depois dele, é preciso um aceite para o novo.
      if (reason !== 'CONSENT_FOR_ANOTHER_PHONE') return null;
      const last4 = typeof d.consentPhoneLast4 === 'string' && /^\d{4}$/.test(d.consentPhoneLast4) ? d.consentPhoneLast4 : null;
      return last4
        ? `O aceite registrado vale para outro telefone (final ${last4}), não para o telefone atual do contato`
        : 'O aceite registrado vale para outro telefone, não para o telefone atual do contato';
    }
    case 'CONTACT_SUPPRESSED': {
      const label = describeSuppressionReason(d.reason);
      return label ? `Motivo: ${label}` : null;
    }
    case 'INSS_CONTACT_RESTRICTED': {
      const date = formatShortDate(d.allowedFrom ?? d.until ?? d.retryAt);
      if (date) return `Contato liberado a partir de ${date}`;
      const reason = normalizeCode(d.reason);
      if (reason === 'CONSENT_NOT_DIRECT') {
        return normalizeCode(d.legalBasis) === 'LEGITIMATE_INTEREST'
          ? 'Lead do Margens: para beneficiário do INSS, o legítimo interesse não basta; registre a autorização dada diretamente à empresa'
          : 'A autorização precisa ter sido dada diretamente à empresa, não a um parceiro';
      }
      if (reason === 'MISSING_BENEFIT_GRANT_DATE') return 'Falta a data de concessão do benefício (DDB) no cadastro do contato';
      return null;
    }
    default: {
      const moment = formatMoment(d.retryAt ?? d.nextWindowAt ?? d.until, now);
      return moment ? `Disponível de novo: ${moment}` : null;
    }
  }
};

/** NUMBER_TOO_NEW: horas entre `firstConnectedAt` e `until` (ou `null` se faltar alguma data). */
const newNumberHoursFromDetails = (details) => {
  const start = toDate(details?.firstConnectedAt);
  const end = toDate(details?.until);
  if (!start || !end) return null;
  const hours = Math.round((end.getTime() - start.getTime()) / 3_600_000);
  return hours > 0 ? hours : null;
};

/**
 * Texto completo para um bloqueio de política.
 * Devolve `null` quando o código não é de outreach.
 */
export const resolveOutreachErrorCopy = (code, details, { now } = {}) => {
  const normalized = normalizeCode(code);
  if (!normalized || !OUTREACH_CODE_SET.has(normalized)) return null;
  const base = OUTREACH_ERROR_COPY[normalized];
  let { title, description } = base;
  if (normalized === 'NUMBER_RESTRICTED') {
    const reason = describeRestrictionReason(details?.reason);
    title = reason.title;
    description = reason.description;
  }
  if (normalized === 'CONTACT_FOLLOW_UP_TOO_SOON') {
    // `details.followUpHours` = limite efetivo do tenant (`limits.followUpHours`); sem ele, o padrão de 72 h.
    const hours = asNumber(details?.followUpHours);
    if (hours !== null && hours > 0) {
      description = `O contato não respondeu à mensagem anterior; o lembrete só pode sair ${hours} h depois dela.`;
    }
  }
  if (normalized === 'MISSING_LEGAL_BASIS' && normalizeCode(details?.reason) === 'LEGITIMATE_INTEREST_DISABLED') {
    // Lead do Margens com registro de legítimo interesse, mas a empresa não ligou essa base legal.
    title = 'Legítimo interesse desligado';
    description =
      'Este lead veio do Margens e pode ser abordado por legítimo interesse, mas a sua empresa ainda não ligou essa opção. Peça a um administrador para ligá-la em Configurações › Proteção do WhatsApp › Base legal da abordagem, ou registre o consentimento do contato.';
  }
  if (normalized === 'NUMBER_TOO_NEW') {
    // O prazo é configurável (`limits.newNumberHours`): quando a API manda as duas datas, usamos as horas reais.
    const hours = newNumberHoursFromDetails(details);
    if (hours !== null) {
      description = `Nas primeiras ${hours} h após conectar, o número só responde a quem escrever, para não ser restringido.`;
    }
  }
  return {
    code: normalized,
    title,
    description,
    detail: buildDetail(normalized, details, now),
    kind: 'policy',
    retryable: false,
  };
};

/** Extrai `{ code, message, details, status }` de um erro do `lib/api.js` ou de um objeto já normalizado. */
export const extractApiErrorInfo = (error) => {
  if (!error || typeof error !== 'object') {
    return { code: null, message: typeof error === 'string' ? error : null, details: null, status: null };
  }
  const payloadError = error.payload?.error && typeof error.payload.error === 'object' ? error.payload.error : null;
  const nested = error.error && typeof error.error === 'object' ? error.error : null;
  const source = payloadError ?? nested ?? error;
  const code = normalizeCode(source.code ?? error.payload?.code ?? error.code);
  const details = source.details && typeof source.details === 'object' ? source.details : error.details && typeof error.details === 'object' ? error.details : null;
  const message = typeof source.message === 'string' && source.message.trim() ? source.message.trim() : typeof error.message === 'string' ? error.message : null;
  const status = typeof error.status === 'number' ? error.status : typeof source.status === 'number' ? source.status : null;
  return { code, message, details, status };
};

/** Atalho: copy de outreach para um erro qualquer (ou `null`). */
export const resolveOutreachErrorFromError = (error, options) => {
  const info = extractApiErrorInfo(error);
  return resolveOutreachErrorCopy(info.code, info.details, options);
};

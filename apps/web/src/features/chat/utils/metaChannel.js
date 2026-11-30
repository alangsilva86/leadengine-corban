import { format, isSameDay } from 'date-fns';
import { ptBR } from 'date-fns/locale';

/**
 * Canais da Meta no Inbox (Messenger e Instagram Direct) — contrato em docs/meta-channels.md §4 e §5.3.
 * Funções puras: identidade do canal, janela de resposta e erros de envio.
 */

export const META_CHANNELS = ['MESSENGER', 'INSTAGRAM'];

export const CHANNEL_LABELS = {
  WHATSAPP: 'WhatsApp',
  MESSENGER: 'Messenger',
  INSTAGRAM: 'Instagram',
};

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const pickString = (...values) => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
};

const normalizeChannelValue = (value) => (typeof value === 'string' ? value.trim().toUpperCase() : null);

/** `ticket.metadata.meta` (§4) ou `null`. */
export const getTicketMeta = (ticket) => {
  const meta = ticket?.metadata?.meta;
  return isRecord(meta) ? meta : null;
};

/** 'MESSENGER' | 'INSTAGRAM' quando a conversa é da Meta; senão `null`. */
export const resolveMetaChannel = (ticket) => {
  if (!ticket) return null;
  const candidates = [ticket.channel, getTicketMeta(ticket)?.channel];
  for (const candidate of candidates) {
    const normalized = normalizeChannelValue(candidate);
    if (normalized && META_CHANNELS.includes(normalized)) return normalized;
  }
  return null;
};

export const isMetaTicket = (ticket) => resolveMetaChannel(ticket) !== null;

/** Canal para exibição: 'MESSENGER' | 'INSTAGRAM' | 'WHATSAPP' | null. */
export const resolveTicketChannel = (ticket, { isWhatsApp = false } = {}) => {
  const meta = resolveMetaChannel(ticket);
  if (meta) return meta;
  if (normalizeChannelValue(ticket?.channel) === 'WHATSAPP' || isWhatsApp) return 'WHATSAPP';
  return null;
};

const withAt = (value) => {
  if (!value) return null;
  return value.startsWith('@') ? value : `@${value}`;
};

/** @handle do cliente no Instagram (quando a API informa). */
export const resolveMetaContactHandle = (ticket) => {
  if (resolveMetaChannel(ticket) !== 'INSTAGRAM') return null;
  return withAt(pickString(getTicketMeta(ticket)?.username));
};

/**
 * Conta da empresa por onde a conversa chega: "@conta" no Instagram, nome da Página no Messenger.
 * Usa o ativo conectado (GET /meta/status ou evento `meta.asset.updated`); sem ele, campos opcionais do ticket.
 */
export const resolveMetaViaLabel = (ticket, asset = null) => {
  const channel = resolveMetaChannel(ticket);
  if (!channel) return null;
  const meta = getTicketMeta(ticket) ?? {};
  if (channel === 'INSTAGRAM') {
    const handle = withAt(pickString(asset?.username, meta.assetUsername, meta.accountUsername));
    return handle ?? pickString(asset?.name, meta.assetName, meta.pageName) ?? CHANNEL_LABELS.INSTAGRAM;
  }
  return pickString(asset?.name, meta.assetName, meta.pageName) ?? CHANNEL_LABELS.MESSENGER;
};

/** Referral do anúncio (Click-to-Messenger/Direct) de um ticket ou de uma mensagem. */
export const resolveReferral = (source) => {
  const referral = source?.metadata?.meta?.referral;
  return isRecord(referral) ? referral : null;
};

/** Veio de anúncio (tem `adId` ou `source: ADS`) ou de outro link (m.me, ig.me)? */
export const isAdReferral = (referral) => {
  if (!referral) return false;
  const source = normalizeChannelValue(referral.source);
  return Boolean(referral.adId) || !source || source === 'ADS';
};

// ---------------------------------------------------------------------------
// Janela de resposta (GET /api/integrations/meta/tickets/:ticketId/window)
// ---------------------------------------------------------------------------

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
export const WINDOW_WARNING_MS = 2 * HOUR;
export const WINDOW_DANGER_MS = 30 * MINUTE;

const parseDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** "5h12", "42 min", "3d 4h", "menos de 1 min". */
export const formatWindowRemaining = (ms) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const totalMinutes = Math.max(0, Math.floor(ms / MINUTE));
  if (totalMinutes < 1) return 'menos de 1 min';
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return `${totalHours}h${String(minutes).padStart(2, '0')}`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
};

/** "14:32" no mesmo dia; "05/12 às 14:32" em outro. */
const formatDeadline = (date, now) =>
  isSameDay(date, now)
    ? format(date, 'HH:mm', { locale: ptBR })
    : `${format(date, 'dd/MM', { locale: ptBR })} às ${format(date, 'HH:mm', { locale: ptBR })}`;

const channelName = (channel) => CHANNEL_LABELS[channel] ?? 'Messenger';

export const metaWindowClosedText = (channel) =>
  `Você só pode responder pelo ${channelName(channel)} quando o cliente escrever de novo.`;

/**
 * Estado da janela para exibir no composer, recalculado localmente (contagem regressiva) a partir da última
 * resposta da API. Devolve `null` quando não há dado (carregando, sem permissão, erro): o composer segue liberado
 * e a API recusa o envio se for o caso (409 META_WINDOW_CLOSED).
 *
 * `state`: 'open' | 'human_agent' | 'closed'; `tone`: 'success' | 'warning' | 'danger'.
 */
export const describeMetaWindow = (windowInfo, { now = Date.now(), channel = null } = {}) => {
  if (!isRecord(windowInfo)) return null;
  const nowDate = new Date(now);
  const resolvedChannel = normalizeChannelValue(windowInfo.channel) ?? channel;
  const rawState = normalizeChannelValue(windowInfo.state);
  const closesAt = parseDate(windowInfo.closesAt);
  const humanAgentUntil = parseDate(windowInfo.humanAgentUntil);

  let state = rawState === 'OPEN' ? 'open' : rawState === 'HUMAN_AGENT' ? 'human_agent' : rawState === 'CLOSED' ? 'closed' : null;
  if (!state) return null;
  if (windowInfo.canSend === false) state = 'closed';

  // A contagem local passa do prazo antes da próxima consulta: janela padrão → resposta manual → fechada.
  if (state === 'open' && closesAt && closesAt.getTime() <= now) {
    state = humanAgentUntil && humanAgentUntil.getTime() > now ? 'human_agent' : 'closed';
  }
  if (state === 'human_agent' && humanAgentUntil && humanAgentUntil.getTime() <= now) {
    state = 'closed';
  }

  if (state === 'open') {
    const remainingMs = closesAt ? closesAt.getTime() - now : null;
    const remaining = formatWindowRemaining(remainingMs);
    const tone =
      remainingMs === null ? 'success' : remainingMs < WINDOW_DANGER_MS ? 'danger' : remainingMs < WINDOW_WARNING_MS ? 'warning' : 'success';
    const deadline = closesAt ? formatDeadline(closesAt, nowDate) : null;
    return {
      state,
      tone,
      canSend: true,
      channel: resolvedChannel,
      closesAt,
      remainingMs,
      label: deadline ? `Janela aberta · responda até ${deadline}` : 'Janela aberta',
      countdown: remaining,
      // Texto estável para leitor de tela (a contagem muda a cada minuto e não deve ser anunciada).
      srLabel: deadline ? `Janela de resposta aberta. Responda até ${deadline}.` : 'Janela de resposta aberta.',
      description:
        tone === 'success'
          ? null
          : tone === 'warning'
            ? 'Faltam menos de 2 horas para a janela fechar.'
            : 'Faltam menos de 30 minutos para a janela fechar.',
    };
  }

  if (state === 'human_agent') {
    const until = humanAgentUntil ? format(humanAgentUntil, 'dd/MM', { locale: ptBR }) : null;
    return {
      state,
      tone: 'warning',
      canSend: true,
      channel: resolvedChannel,
      closesAt: humanAgentUntil,
      remainingMs: humanAgentUntil ? humanAgentUntil.getTime() - now : null,
      label: until ? `Só respostas manuais até ${until}` : 'Só respostas manuais',
      countdown: null,
      srLabel: until
        ? `A janela padrão fechou. Você ainda pode responder escrevendo a mensagem até ${until}.`
        : 'A janela padrão fechou. Você ainda pode responder escrevendo a mensagem.',
      description: 'A janela padrão fechou: escreva a resposta você mesmo, sem respostas automáticas.',
    };
  }

  return {
    state: 'closed',
    tone: 'danger',
    canSend: false,
    channel: resolvedChannel,
    closesAt: null,
    remainingMs: null,
    label: 'Janela fechada',
    countdown: null,
    srLabel: 'Janela de resposta fechada.',
    description: metaWindowClosedText(resolvedChannel),
  };
};

/**
 * Formato `windowState` do Inbox ('open' | 'closing' | 'closed') a partir da janela da Meta — usado pelas regras
 * que só olham se a janela está aberta (ex.: bloqueio de contato "não iniciar conversa").
 */
export const toInboxWindowState = (described) => {
  if (!described) return null;
  if (described.state === 'closed') return { state: 'closed', isOpen: false, label: described.label, shortLabel: null };
  return {
    state: described.tone === 'success' || described.state === 'human_agent' ? 'open' : 'closing',
    isOpen: true,
    label: described.label,
    shortLabel: null,
  };
};

// ---------------------------------------------------------------------------
// Erros de envio (POST /api/tickets/messages)
// ---------------------------------------------------------------------------

export const META_WINDOW_CLOSED = 'META_WINDOW_CLOSED';
export const META_SEND_FAILED = 'META_SEND_FAILED';
export const META_SEND_ERROR_CODES = new Set([META_WINDOW_CLOSED, META_SEND_FAILED]);

const pickRecord = (...values) => values.find((value) => isRecord(value)) ?? null;

const extractCode = (error) =>
  normalizeChannelValue(
    pickString(error?.payload?.error?.code, error?.payload?.code, error?.error?.code, error?.code),
  );

/**
 * Erros de envio da Meta → texto da tela. `null` para os demais códigos (seguem o fluxo do WhatsApp).
 * - 409 META_WINDOW_CLOSED: a API manda a frase pronta em `message`.
 * - 502 META_SEND_FAILED: `issue { title, action, helpUrl? }` (em `error.details.issue`, `error.issue` ou na raiz).
 */
export const resolveMetaSendError = (error) => {
  const code = extractCode(error);
  if (!code || !META_SEND_ERROR_CODES.has(code)) return null;
  const apiMessage = pickString(error?.payload?.error?.message, error?.error?.message);

  if (code === META_WINDOW_CLOSED) {
    return {
      code,
      kind: 'window',
      tone: 'policy',
      title: 'Janela de resposta fechada',
      description: apiMessage ?? 'Você só pode responder quando o cliente escrever de novo.',
      actionLabel: null,
      actionHref: null,
    };
  }

  const issue = pickRecord(
    error?.payload?.error?.details?.issue,
    error?.payload?.error?.issue,
    error?.payload?.issue,
    error?.payload?.details?.issue,
    error?.error?.details?.issue,
    error?.error?.issue,
    error?.details?.issue,
    error?.issue,
  );
  const helpUrl = pickString(issue?.helpUrl);
  return {
    code,
    kind: 'send',
    tone: 'error',
    title: pickString(issue?.title) ?? 'Mensagem não enviada',
    description: pickString(issue?.action) ?? apiMessage ?? 'Tente de novo em instantes.',
    actionLabel: helpUrl ? 'Ver como resolver' : null,
    actionHref: helpUrl,
  };
};

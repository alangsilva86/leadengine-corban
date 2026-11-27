import { describeRestrictionReason, formatMoment } from '@/lib/outreach-errors.js';

/**
 * "Saúde do número" a partir de GET /api/outreach/instances/:id/health:
 * `{ firstContactsToday, dailyLimit, nextAllowedAt, paused:{until,reason}|null, hardStop:{reason,until}|null,
 *    capStatus, quota:{total,used,cycleEndsAt}|null, replyRate7d, possibleBlockRate, firstConnectedAt,
 *    budget:{base,factors,resetAt}, outreachEnabled, newNumberHours, newNumberUntil }`
 *
 * `newNumberHours` (limite `newNumberHours` do tenant) e `newNumberUntil` (ISO; `null` = data da primeira conexão
 * desconhecida) vêm da API. Versões antigas da API não mandam esses campos: aí usamos 72 h a partir de
 * `firstConnectedAt`, como antes.
 */

/** Padrão da API para `limits.newNumberHours` (usado só quando a API não informa). */
const DEFAULT_NEW_NUMBER_HOURS = 72;

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const toTime = (value) => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

/**
 * Período de "número novo" (checagem 9: sem primeiros contatos). `null` quando o número já passou dele.
 * @returns {{ hours: number, until: number|null, unknownStart: boolean } | null}
 */
export const resolveNewNumberWindow = (health, now = Date.now()) => {
  if (!health || typeof health !== 'object') return null;
  const apiHours = num(health.newNumberHours);
  const hours = apiHours !== null && apiHours > 0 ? apiHours : DEFAULT_NEW_NUMBER_HOURS;
  if ('newNumberUntil' in health && health.newNumberUntil !== undefined) {
    // `null`: sem data da primeira conexão. A API conta o prazo a partir da primeira tentativa de primeiro contato.
    if (health.newNumberUntil === null) return { hours, until: null, unknownStart: true };
    const until = toTime(health.newNumberUntil);
    return until !== null && until > now ? { hours, until, unknownStart: false } : null;
  }
  // API antiga: calcula a partir de `firstConnectedAt` (sem data, não marcamos como novo).
  const connectedAt = toTime(health.firstConnectedAt);
  if (connectedAt === null) return null;
  const until = connectedAt + hours * 3_600_000;
  return now < until ? { hours, until, unknownStart: false } : null;
};

/** 0.18 ou 18 → "18%". */
export const formatRate = (value) => {
  const rate = num(value);
  if (rate === null) return null;
  const percent = rate <= 1 ? rate * 100 : rate;
  return `${Math.round(percent)}%`;
};

export const CAP_STATUS_LABELS = Object.freeze({
  NONE: 'Sem aviso',
  FIRST_WARNING: '1º aviso: limite reduzido pela metade',
  SECOND_WARNING: '2º aviso: novas conversas pausadas',
  CAPPED: 'Limite do WhatsApp atingido',
});

export const capStatusLabel = (status) =>
  CAP_STATUS_LABELS[String(status ?? '').toUpperCase()] ?? 'Sem informação do WhatsApp';

/**
 * @returns {{ tone: 'success'|'warning'|'danger'|'info'|'neutral', label: string, title: string|null, description: string|null,
 *   until: string|null, usage: string|null }}
 */
export const deriveNumberHealth = (health, { now = Date.now() } = {}) => {
  if (!health || typeof health !== 'object') {
    return { tone: 'neutral', label: 'Sem dados', title: null, description: null, until: null, usage: null };
  }
  const used = num(health.firstContactsToday);
  const limit = num(health.dailyLimit);
  const usage = used !== null && limit !== null ? `${used} de ${limit} primeiros contatos hoje` : null;

  if (health.hardStop) {
    const reason = describeRestrictionReason(health.hardStop.reason);
    const until = formatMoment(health.hardStop.until, now);
    return {
      tone: 'danger',
      label: 'Bloqueado',
      description: reason.description,
      title: reason.title,
      until: until ? `Previsão de liberação: ${until}` : 'Sem previsão de liberação',
      usage,
    };
  }
  // Início de conversas desligado na empresa: o número só responde (pausas e limites não se aplicam).
  if (health.outreachEnabled === false) {
    return {
      tone: 'neutral',
      label: 'Só respostas',
      title: 'Início de conversas desativado',
      description: 'O número só responde a quem escreveu nas últimas 24 h.',
      until: null,
      usage: null,
    };
  }
  if (health.paused) {
    const reason = describeRestrictionReason(health.paused.reason);
    const until = formatMoment(health.paused.until, now);
    return {
      tone: 'warning',
      label: 'Pausado',
      description: reason.description,
      title: reason.title,
      // `until: null` = sem previsão (ex.: restrição do WhatsApp sem data de fim informada).
      until: until ? `Primeiros contatos voltam ${until}` : 'Sem previsão de liberação',
      usage,
    };
  }
  const newNumber = resolveNewNumberWindow(health, now);
  if (newNumber) {
    const until = newNumber.until !== null ? formatMoment(newNumber.until, now) : null;
    return {
      tone: 'info',
      label: 'Número novo',
      title: 'Número novo',
      description: newNumber.unknownStart
        ? `Ainda não sabemos quando o número conectou pela primeira vez; por segurança, primeiros contatos esperam ${newNumber.hours} h a partir da primeira tentativa.`
        : `Nas primeiras ${newNumber.hours} h o número só responde a quem escrever.`,
      until: until ? `Primeiros contatos liberados: ${until}` : null,
      usage,
    };
  }
  const capStatus = String(health.capStatus ?? '').toUpperCase();
  if (capStatus === 'SECOND_WARNING' || capStatus === 'CAPPED') {
    return {
      tone: 'warning',
      label: 'Limite do WhatsApp',
      title: 'Limite de novas conversas do WhatsApp',
      description: 'O WhatsApp limitou novas conversas neste ciclo. Respostas continuam liberadas.',
      until: formatMoment(health.quota?.cycleEndsAt, now) ? `Ciclo termina ${formatMoment(health.quota?.cycleEndsAt, now)}` : null,
      usage,
    };
  }
  if (limit !== null && used !== null && used >= limit) {
    return {
      tone: 'neutral',
      label: 'Limite de hoje',
      title: 'Limite diário atingido',
      description: 'Os primeiros contatos de hoje acabaram; respostas continuam liberadas.',
      until: formatMoment(health.budget?.resetAt, now) ? `Renova ${formatMoment(health.budget?.resetAt, now)}` : null,
      usage,
    };
  }
  if (capStatus === 'FIRST_WARNING') {
    return {
      tone: 'warning',
      label: 'Atenção',
      title: 'Aviso do WhatsApp',
      description: 'O WhatsApp avisou sobre o volume de novas conversas; reduzimos o limite diário pela metade.',
      until: null,
      usage,
    };
  }
  return {
    tone: 'success',
    label: 'Saudável',
    title: 'Saudável',
    description: null,
    until: null,
    usage,
  };
};

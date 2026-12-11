import { prisma } from '../../lib/prisma';
import {
  computeDailyLimit,
  evaluateHealth,
  type BudgetFactor,
  type DeliveryStats,
  type HealthEvaluation,
  type QuotaInfo,
  type ReplyStats,
} from './budget';
import { localDayBounds } from './hours';
import {
  patchInstanceOutreachState,
  resolveFirstContactPause,
  resolveHardStop,
  toDate,
  type EffectivePause,
  type InstanceOutreachState,
} from './instance-state';
import { fingerprintPhone } from './phone-hash';
import type { OutreachSettings } from './settings';

/**
 * Números do número de WhatsApp (instância) usados nas checagens 8–11 e em GET /api/outreach/instances/:id/health.
 * Contagens vêm de `outreach_events` (índice tenant/instância/tipo/data), nunca de varreduras em `messages`.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const EVENT_LOOKBACK_MS = 30 * DAY_MS;
const DELIVERY_SAMPLE_SIZE = 50;
const DELIVERY_MIN_AGE_MS = 48 * HOUR_MS;
/** Teto da leitura de 7 dias (orçamento máx. 80/dia ≈ 560/semana): o dia corrente vem primeiro (ordem decrescente). */
const RECENT_FIRST_CONTACTS_LIMIT = 1_000;
const NUMBER_AGE_APPROVED = 'NUMBER_AGE_APPROVED';

export type InstanceSnapshot = {
  state: InstanceOutreachState;
  firstConnectedAt: Date | null;
  newNumberUntil: Date | null;
  quota: QuotaInfo | null;
  firstContactsToday: number;
  lastFirstContactAt: Date | null;
  dayStart: Date;
  resetAt: Date;
  replies: ReplyStats;
  delivery: DeliveryStats;
  health: HealthEvaluation;
  restrictionClearedAt: Date | null;
  eventPause: EffectivePause | null;
  dailyLimit: number;
  budgetBase: number;
  budgetFactors: BudgetFactor[];
};

const readPausedUntil = (details: unknown): Date | null => {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const value = (details as Record<string, unknown>).pausedUntil;
  return typeof value === 'string' ? toDate(value) : null;
};

const maxDate = (...dates: Array<Date | null | undefined>): Date | null =>
  dates.reduce<Date | null>((best, date) => (date && (!best || date.getTime() > best.getTime()) ? date : best), null);

const resolveQuota = (state: InstanceOutreachState): QuotaInfo | null => {
  const { quotaTotal, quotaUsed, capStatus } = state;
  if (quotaTotal === null || quotaUsed === null) return null;
  const cycleEndsAt = toDate(state.cycleEndsAt);
  // O broker pode informar 0/0 com fim no início da época Unix quando não há cota publicada.
  const cycleTimestamp = cycleEndsAt?.getTime();
  if (capStatus === 'NONE' && quotaTotal === 0 && quotaUsed === 0
    && cycleTimestamp !== undefined && cycleTimestamp >= 0 && cycleTimestamp <= 1_000) {
    return null;
  }
  return { total: quotaTotal, used: quotaUsed, cycleEndsAt };
};

const resolveNewNumberUntil = async ({ tenantId, instanceId, phoneNumber, firstConnectedAt, hours, now }: {
  tenantId: string;
  instanceId: string;
  phoneNumber: string | null;
  firstConnectedAt: Date | null;
  hours: number;
  now: Date;
}): Promise<Date | null> => {
  if (!firstConnectedAt) return null;
  const standardUntil = new Date(firstConnectedAt.getTime() + hours * HOUR_MS);
  const phone = fingerprintPhone(phoneNumber);
  if (!phone || standardUntil <= now) return standardUntil;

  // A liberação fica vinculada ao telefone e ao pareamento vigentes, sem alterar a data usada na rampa.
  const approval = await prisma.outreachEvent.findFirst({
    where: {
      tenantId,
      instanceId,
      type: 'SETTINGS_CHANGED',
      code: NUMBER_AGE_APPROVED,
      createdAt: { gte: firstConnectedAt, lte: now },
    },
    orderBy: { createdAt: 'desc' },
    select: { details: true, createdAt: true },
  });
  const details = approval?.details;
  if (approval && details && typeof details === 'object' && !Array.isArray(details)
    && details.phoneHash === phone.hash && details.firstConnectedAt === firstConnectedAt.toISOString()) {
    return approval.createdAt;
  }
  return standardUntil;
};

export const loadInstanceSnapshot = async ({
  tenantId,
  instanceId,
  phoneNumber,
  state,
  settings,
  now,
  stampFirstConnection = false,
}: {
  tenantId: string;
  instanceId: string;
  phoneNumber: string | null;
  state: InstanceOutreachState;
  settings: OutreachSettings;
  now: Date;
  /** Sem data de primeira conexão conhecida, grava `now` (conservador: começa a contar as 72 h agora). */
  stampFirstConnection?: boolean;
}): Promise<InstanceSnapshot> => {
  const limits = settings.limits;
  const { start: dayStart, end: resetAt } = localDayBounds(now, settings.timezone);
  const nowMs = now.getTime();

  // Primeiros contatos dos últimos 7 dias, do mais recente para o mais antigo, numa leitura só (índice
  // tenant/instância/tipo/data): daí saem a contagem do dia (o dia local começa dentro dessa janela), a última vez
  // (ritmo; um primeiro contato com mais de 7 dias nunca pesa no ritmo, que vai até 1 h) e a taxa de resposta.
  const recentWindowStart = new Date(nowMs - 7 * DAY_MS);
  const [recentFirstContacts, statusEvents, earliestMessage] = await Promise.all([
    prisma.outreachEvent.findMany({
      where: { tenantId, instanceId, type: 'FIRST_CONTACT_SENT', createdAt: { gte: recentWindowStart } },
      orderBy: { createdAt: 'desc' },
      select: { contactId: true, createdAt: true },
      take: RECENT_FIRST_CONTACTS_LIMIT,
    }),
    prisma.outreachEvent.findMany({
      where: {
        tenantId,
        instanceId,
        type: { in: ['RESTRICTION_DETECTED', 'RESTRICTION_CLEARED', 'CAP_WARNING'] },
        createdAt: { gte: new Date(nowMs - EVENT_LOOKBACK_MS) },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: { type: true, code: true, details: true, createdAt: true },
    }),
    state.firstConnectedAt
      ? Promise.resolve(null)
      : prisma.message.findFirst({
          // Depois de um reset/troca de número, mensagens do número anterior não provam idade do número atual.
          where: { tenantId, instanceId, ...(state.numberSince ? { createdAt: { gte: new Date(state.numberSince) } } : {}) },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
  ]);

  // Pausas gravadas como evento (resiste a sobrescritas de metadata) e fim da última restrição.
  let eventPause: EffectivePause | null = null;
  let restrictionClearedAt: Date | null = toDate(state.restrictionClearedAt);
  let lastLowReplyPauseAt: Date | null = null;
  let lastPossibleBlockPauseAt: Date | null = null;
  for (const event of statusEvents ?? []) {
    const pausedUntil = readPausedUntil(event.details);
    if (pausedUntil && pausedUntil.getTime() > nowMs && (!eventPause?.until || pausedUntil > eventPause.until)) {
      eventPause = { until: pausedUntil, reason: event.code ?? event.type };
    }
    if (event.type === 'RESTRICTION_CLEARED') restrictionClearedAt = maxDate(restrictionClearedAt, event.createdAt);
    if (event.code === 'HEALTH_LOW_REPLY_RATE') lastLowReplyPauseAt = maxDate(lastLowReplyPauseAt, event.createdAt);
    if (event.code === 'HEALTH_POSSIBLE_BLOCK') lastPossibleBlockPauseAt = maxDate(lastPossibleBlockPauseAt, event.createdAt);
  }
  if (eventPause) {
    eventPause = { ...eventPause, reason: normalizePauseReason(eventPause.reason) };
  }

  // Primeira conexão: broker → metadata; senão a primeira mensagem do número; senão "agora" (carimbado).
  let firstConnectedAt = toDate(state.firstConnectedAt) ?? earliestMessage?.createdAt ?? null;
  if (!firstConnectedAt && stampFirstConnection) {
    firstConnectedAt = now;
    await patchInstanceOutreachState(prisma, tenantId, instanceId, { firstConnectedAt: now.toISOString() });
  }
  const newNumberUntil = await resolveNewNumberUntil({ tenantId, instanceId, phoneNumber, firstConnectedAt, hours: limits.newNumberHours, now });

  const firstContacts7d = recentFirstContacts ?? [];
  const dayStartMs = dayStart.getTime();
  const firstContactsToday = firstContacts7d.filter((event) => event.createdAt.getTime() >= dayStartMs).length;
  const lastEventAt = firstContacts7d[0]?.createdAt ?? null;

  // Taxa de resposta: primeiros contatos dos últimos 7 dias (desde a última pausa por taxa baixa).
  const replyWindowStart = maxDate(recentWindowStart, lastLowReplyPauseAt) as Date;
  const replyWindowStartMs = replyWindowStart.getTime();
  const replySample = firstContacts7d.filter((event) => event.createdAt.getTime() >= replyWindowStartMs);
  const contactIds = [...new Set(replySample.map((event) => event.contactId).filter((id): id is string => Boolean(id)))];
  const inbound = contactIds.length
    ? await prisma.message.findMany({
        where: { tenantId, instanceId, direction: 'INBOUND', contactId: { in: contactIds }, createdAt: { gte: replyWindowStart } },
        select: { contactId: true, createdAt: true },
      })
    : [];
  const lastInboundByContact = new Map<string, number>();
  for (const message of inbound ?? []) {
    const current = lastInboundByContact.get(message.contactId) ?? 0;
    lastInboundByContact.set(message.contactId, Math.max(current, message.createdAt.getTime()));
  }
  const replies: ReplyStats = {
    sent: replySample.length,
    replied: replySample.filter(
      (event) => event.contactId && (lastInboundByContact.get(event.contactId) ?? 0) > event.createdAt.getTime()
    ).length,
  };

  // "Possível bloqueio": últimos 50 primeiros contatos com 48 h+ (desde a última pausa por esse motivo).
  const deliveryFloor = maxDate(new Date(nowMs - EVENT_LOOKBACK_MS), lastPossibleBlockPauseAt) as Date;
  const deliveryEvents = await prisma.outreachEvent.findMany({
    where: {
      tenantId,
      instanceId,
      type: 'FIRST_CONTACT_SENT',
      messageId: { not: null },
      createdAt: { gte: deliveryFloor, lte: new Date(nowMs - DELIVERY_MIN_AGE_MS) },
    },
    orderBy: { createdAt: 'desc' },
    take: DELIVERY_SAMPLE_SIZE,
    select: { messageId: true },
  });
  const messageIds = (deliveryEvents ?? []).map((event) => event.messageId).filter((id): id is string => Boolean(id));
  const deliveryMessages = messageIds.length
    ? await prisma.message.findMany({
        where: { tenantId, id: { in: messageIds } },
        select: { id: true, status: true, deliveredAt: true, readAt: true },
      })
    : [];
  const delivery: DeliveryStats = {
    sample: (deliveryMessages ?? []).length,
    undelivered: (deliveryMessages ?? []).filter(
      (message) => !(message.status === 'DELIVERED' || message.status === 'READ' || message.deliveredAt || message.readAt)
    ).length,
  };

  const health = evaluateHealth({ now, replies, delivery, limits });

  const quota = resolveQuota(state);
  const budget = computeDailyLimit({
    now,
    firstConnectedAt: firstConnectedAt ?? now,
    limits,
    quota,
    capStatus: state.capStatus,
    replyRate: health.replyRate,
    restrictionClearedAt,
    budgetOverride: state.budgetOverride,
  });

  return {
    state,
    firstConnectedAt,
    newNumberUntil,
    quota,
    firstContactsToday,
    lastFirstContactAt: maxDate(lastEventAt, toDate(state.lastFirstContactAt)),
    dayStart,
    resetAt,
    replies,
    delivery,
    health,
    restrictionClearedAt,
    eventPause,
    dailyLimit: budget.limit,
    budgetBase: budget.base,
    budgetFactors: budget.factors,
  };
};

/** Códigos de evento → motivo exibido (o web casa por regex: TIMELOCK/463/CAP/POSSIBLE/REPLY…). */
const normalizePauseReason = (code: string): string => {
  if (code === '463') return 'REACHOUT_RESTRICTED_463';
  if (code.startsWith('HEALTH_')) return code.slice('HEALTH_'.length);
  if (code === 'SECOND_WARNING') return 'NEW_CHAT_CAP_SECOND_WARNING';
  if (code === 'CAPPED') return 'NEW_CHAT_CAPPED';
  return code;
};

/** Pausa efetiva de primeiros contatos: estado + eventos + saúde calculada agora. */
export const resolveSnapshotPause = (snapshot: InstanceSnapshot, settings: OutreachSettings, now: Date): EffectivePause | null => {
  const extra: EffectivePause[] = [];
  if (snapshot.eventPause) extra.push(snapshot.eventPause);
  if (snapshot.health.pause) extra.push({ until: snapshot.health.pause.until, reason: snapshot.health.pause.reason });
  return resolveFirstContactPause({ state: snapshot.state, now, limits: settings.limits, extra });
};

/** Corpo de GET /api/outreach/instances/:instanceId/health. */
export const buildHealthView = (
  instanceId: string,
  snapshot: InstanceSnapshot,
  settings: OutreachSettings,
  now: Date
) => {
  const pause = resolveSnapshotPause(snapshot, settings, now);
  const hardStop = resolveHardStop(snapshot.state, now);
  const pacingMs = settings.limits.pacingSeconds * 1000;
  const nextByPacing = snapshot.lastFirstContactAt
    ? new Date(snapshot.lastFirstContactAt.getTime() + pacingMs)
    : null;
  const candidates = [
    nextByPacing && nextByPacing.getTime() > now.getTime() ? nextByPacing : null,
    snapshot.firstContactsToday >= snapshot.dailyLimit ? snapshot.resetAt : null,
    pause?.until ?? null,
    hardStop?.until ?? null,
  ];
  const blockedIndefinitely = (pause && !pause.until) || (hardStop && !hardStop.until);
  const nextAllowedAt = blockedIndefinitely ? null : maxDate(...candidates);
  const newNumberHours = settings.limits.newNumberHours;
  return {
    instanceId,
    firstContactsToday: snapshot.firstContactsToday,
    dailyLimit: snapshot.dailyLimit,
    nextAllowedAt: nextAllowedAt ? nextAllowedAt.toISOString() : null,
    paused: pause ? { until: pause.until ? pause.until.toISOString() : null, reason: pause.reason } : null,
    hardStop: hardStop ? { reason: hardStop.reason, until: hardStop.until ? hardStop.until.toISOString() : null } : null,
    capStatus: snapshot.state.capStatus,
    quota: snapshot.quota && { ...snapshot.quota, cycleEndsAt: snapshot.quota.cycleEndsAt?.toISOString() ?? null },
    replyRate7d: snapshot.health.replyRate,
    possibleBlockRate: snapshot.health.possibleBlockRate,
    firstConnectedAt: snapshot.firstConnectedAt ? snapshot.firstConnectedAt.toISOString() : null,
    // Checagem 9 (NUMBER_TOO_NEW): limite efetivo do tenant e quando o número deixa de ser "novo" (mesma conta da
    // política). `null` sem data de primeira conexão conhecida — a política, nesse caso, conta a partir de agora.
    newNumberHours,
    newNumberUntil: snapshot.newNumberUntil?.toISOString() ?? null,
    budget: { base: snapshot.budgetBase, factors: snapshot.budgetFactors, resetAt: snapshot.resetAt.toISOString() },
    samples: { firstContacts7d: snapshot.replies.sent, replied7d: snapshot.replies.replied, deliverySample: snapshot.delivery.sample },
    stateUpdatedAt: snapshot.state.stateUpdatedAt,
  };
};

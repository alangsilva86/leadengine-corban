import type { OutreachLimits } from './settings';

/**
 * Orçamento diário de primeiros contatos por número (checagem 10) e sinais de saúde (parte da checagem 8).
 * Funções puras: os números de entrada vêm de outreach_events/messages (health.ts).
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

export type CapStatus = 'NONE' | 'FIRST_WARNING' | 'SECOND_WARNING' | 'CAPPED';

export const fullWeeksSince = (from: Date, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - from.getTime()) / WEEK_MS));

/** Rampa: 20 + 10 × semanas completas desde a primeira conexão, teto 80 (o tenant só pode reduzir). */
export const computeRampLimit = (firstConnectedAt: Date, now: Date, limits: OutreachLimits): number =>
  Math.min(limits.dailyCap, limits.rampStart + limits.rampStepPerWeek * fullWeeksSince(firstConnectedAt, now));

export type QuotaInfo = { total: number; used: number; cycleEndsAt: Date | null };

/** No máximo 80% do que resta da cota de conversas novas do WhatsApp, dividido pelos dias que faltam no ciclo. */
export const computeQuotaLimit = (quota: QuotaInfo, now: Date, limits: OutreachLimits): number => {
  const remaining = Math.max(0, quota.total - quota.used);
  const daysLeft = quota.cycleEndsAt
    ? Math.max(1, Math.ceil((quota.cycleEndsAt.getTime() - now.getTime()) / DAY_MS))
    : 1;
  return Math.max(0, Math.floor((limits.quotaUsageShare * remaining) / daysLeft));
};

export type BudgetFactor = 'QUOTA' | 'CAP_FIRST_WARNING' | 'LOW_REPLY_RATE' | 'POST_RESTRICTION' | 'OVERRIDE';

export type DailyLimitInput = {
  now: Date;
  firstConnectedAt: Date;
  limits: OutreachLimits;
  quota: QuotaInfo | null;
  capStatus: CapStatus | null;
  /** Taxa de resposta dos primeiros contatos em 7 dias quando há amostra suficiente; senão `null`. */
  replyRate: number | null;
  /** Fim mais recente de uma restrição (RESTRICTION_CLEARED) — orçamento pela metade por N dias. */
  restrictionClearedAt: Date | null;
  /** Teto manual por número (metadata.outreach.budgetOverride): só reduz. */
  budgetOverride: number | null;
};

/**
 * Limite do dia. As reduções se acumulam (cada uma divide por 2): é o caminho conservador quando vários sinais de
 * risco aparecem juntos.
 */
export const computeDailyLimit = (input: DailyLimitInput): { limit: number; base: number; factors: BudgetFactor[] } => {
  const base = computeRampLimit(input.firstConnectedAt, input.now, input.limits);
  const factors: BudgetFactor[] = [];
  let limit = base;

  if (input.quota) {
    const quotaLimit = computeQuotaLimit(input.quota, input.now, input.limits);
    if (quotaLimit < limit) {
      limit = quotaLimit;
      factors.push('QUOTA');
    }
  }
  if (input.capStatus === 'FIRST_WARNING') {
    limit = Math.floor(limit / 2);
    factors.push('CAP_FIRST_WARNING');
  }
  if (input.replyRate !== null && input.replyRate < input.limits.replyRateHalveBelow) {
    limit = Math.floor(limit / 2);
    factors.push('LOW_REPLY_RATE');
  }
  if (
    input.restrictionClearedAt &&
    input.now.getTime() - input.restrictionClearedAt.getTime() < input.limits.postRestrictionDays * DAY_MS
  ) {
    limit = Math.floor(limit / 2);
    factors.push('POST_RESTRICTION');
  }
  if (typeof input.budgetOverride === 'number' && Number.isFinite(input.budgetOverride) && input.budgetOverride >= 0) {
    const override = Math.floor(input.budgetOverride);
    if (override < limit) {
      limit = override;
      factors.push('OVERRIDE');
    }
  }
  return { limit: Math.max(0, limit), base, factors };
};

export type ReplyStats = { sent: number; replied: number };
export type DeliveryStats = { sample: number; undelivered: number };

export type HealthPause = { reason: 'LOW_REPLY_RATE' | 'POSSIBLE_BLOCK'; until: Date };

export type HealthEvaluation = {
  replyRate: number | null;
  possibleBlockRate: number | null;
  pause: HealthPause | null;
};

/**
 * Saúde do número (exige amostra mínima de 20 primeiros contatos):
 *   * taxa de resposta em 7 dias < 5% → pausa de primeiros contatos por 7 dias (< 10% só reduz o orçamento);
 *   * "possível bloqueio": entre os últimos 50 primeiros contatos com 48 h+, mais de 5% sem DELIVERED/READ →
 *     pausa de 24 h.
 */
export const evaluateHealth = ({
  now,
  replies,
  delivery,
  limits,
}: {
  now: Date;
  replies: ReplyStats;
  delivery: DeliveryStats;
  limits: OutreachLimits;
}): HealthEvaluation => {
  const replyRate = replies.sent >= limits.healthMinSample ? replies.replied / replies.sent : null;
  const possibleBlockRate = delivery.sample >= limits.healthMinSample ? delivery.undelivered / delivery.sample : null;

  let pause: HealthPause | null = null;
  if (possibleBlockRate !== null && possibleBlockRate > limits.possibleBlockRate) {
    pause = { reason: 'POSSIBLE_BLOCK', until: new Date(now.getTime() + limits.possibleBlockPauseHours * HOUR_MS) };
  }
  if (replyRate !== null && replyRate < limits.replyRatePauseBelow) {
    const until = new Date(now.getTime() + limits.replyRatePauseDays * DAY_MS);
    if (!pause || until.getTime() > pause.until.getTime()) {
      pause = { reason: 'LOW_REPLY_RATE', until };
    }
  }
  return { replyRate, possibleBlockRate, pause };
};

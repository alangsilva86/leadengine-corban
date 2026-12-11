import { Prisma } from '@prisma/client';
import { NotFoundError } from '@ticketz/core';
import { WhatsAppTransportError } from '@ticketz/wa-contracts';

import { logger } from '../../../config/logger';
import { getWhatsAppTransport } from '../../../features/whatsapp-transport';
import { prisma } from '../../../lib/prisma';
import { assertWithinRateLimit, RateLimitError } from '../../../utils/rate-limit';
import { isOutreachPolicyError } from '../../outreach/errors';
import { loadOutreachSettings } from '../../outreach/settings';
import { rateKeyForInstance, resolveInstanceRateLimit, sendAdHoc } from '../../ticket-service';

/**
 * Envio pedido pela URA (webhook da instância), com fila.
 *
 * A URA dispara uma mensagem por ligação, várias por minuto, e não repete o pedido. A política de outreach
 * (docs/outreach-guardrails.md) libera um primeiro contato a cada 90 s por número, só em horário de contato e até o
 * teto do dia. Recusar o que chega fora desse ritmo perdia quase todas as mensagens, inclusive a de quem aceitou a
 * oferta na ligação. Por isso o que é recusado por um motivo passageiro fica guardado e sai quando puder:
 *
 * - a mensagem passa de novo pela política inteira na hora de sair (nada é liberado por estar na fila);
 * - sai primeiro a de maior prioridade (quem aceitou na ligação), depois a mais antiga;
 * - cada mensagem tem validade: "tentei falar com você agora há pouco" não faz sentido horas depois;
 * - recusa definitiva (opt-out, conteúdo fora da regra, sem base legal) não espera: a URA recebe o erro.
 *
 * Todo pedido deixa uma linha com o desfecho (enviado, esperando, recusado, vencido) e o motivo: é o que a tela da
 * integração mostra. O texto só fica guardado enquanto a mensagem espera.
 */

export const PRIORITY = { high: 2, normal: 1, low: 0 } as const;
export type PriorityName = keyof typeof PRIORITY;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Validade por prioridade: quem aceitou na ligação pode receber até o dia seguinte; o resto só enquanto é recente. */
const TTL_MS: Record<number, number> = { [PRIORITY.high]: 24 * HOUR_MS, [PRIORITY.normal]: 4 * HOUR_MS, [PRIORITY.low]: 2 * HOUR_MS };
/** Teto de mensagens esperando por número: além disso a fila não esvazia antes de vencer. */
export const MAX_PENDING_PER_INSTANCE = 300;
const LEASE_MS = 2 * MINUTE_MS;
const RETRY_UNKNOWN_MS = MINUTE_MS;
const MAX_UNKNOWN_ATTEMPTS = 5;
const KEEP_FINISHED_MS = 7 * 24 * HOUR_MS;
const TICK_MS = 15_000;

export type WebhookMessage = {
  tenantId: string;
  instanceId: string;
  credentialId: string;
  /** Número para o qual o token foi emitido: se o número da instância mudou, o token não vale mais. */
  phoneNumber: string;
  to: string;
  text: string;
  /** Chave de idempotência do envio. */
  eventKey: string;
};

export class WebhookDeliveryError extends Error {
  constructor(
    public readonly code: 'WEBHOOK_NUMBER_CHANGED' | 'INSTANCE_DISCONNECTED' | 'WEBHOOK_QUEUE_FULL',
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'WebhookDeliveryError';
  }
}

/** Envia agora, pela mesma porta dos outros envios (política de outreach incluída). Lança o motivo da recusa. */
export async function deliverWebhookMessage(message: WebhookMessage) {
  const instance = await prisma.whatsAppInstance.findUnique({ where: { id: message.instanceId } });
  if (!instance || instance.tenantId !== message.tenantId) throw new NotFoundError('WhatsAppInstance', message.instanceId);
  if (instance.phoneNumber !== message.phoneNumber) {
    throw new WebhookDeliveryError('WEBHOOK_NUMBER_CHANGED', 409, 'O número mudou. Gere um novo token para este WhatsApp.');
  }
  const connected = instance.connected ?? instance.status === 'connected';
  if (!connected) throw new WebhookDeliveryError('INSTANCE_DISCONNECTED', 409, 'A instância de WhatsApp está desconectada.');

  assertWithinRateLimit(rateKeyForInstance(instance.tenantId, instance.id), resolveInstanceRateLimit(instance.id));
  const { normalizePayload } = await import('@ticketz/contracts');
  return sendAdHoc({
    instanceId: instance.id,
    tenantId: instance.tenantId,
    to: message.to,
    payload: normalizePayload({ type: 'text', text: message.text }),
    idempotencyKey: message.eventKey,
    rateLimitConsumed: true,
  }, {
    transport: getWhatsAppTransport(),
    kitvoxAuthorization: { credentialId: message.credentialId, eventKey: message.eventKey, phone: message.to },
  });
}

type Failure =
  /** Motivo passageiro: tentar de novo em `retryAt`. `instanceWide` = vale para todas as mensagens do número. */
  | { kind: 'defer'; code: string; retryAt: Date; instanceWide: boolean }
  | { kind: 'reject'; code: string }
  | { kind: 'unknown'; code: string };

const dateFrom = (value: unknown): Date | null => {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** Quando cada bloqueio passageiro da política deixa de valer (campo de `details`) e se vale para o número todo. */
const DEFERRABLE_POLICY: Record<string, { until: string; instanceWide: boolean; fallbackMs: number }> = {
  OUTREACH_PACING: { until: 'retryAt', instanceWide: true, fallbackMs: 2 * MINUTE_MS },
  OUTREACH_DAILY_CAP_REACHED: { until: 'resetAt', instanceWide: true, fallbackMs: HOUR_MS },
  OUTREACH_TENANT_DAILY_CAP_REACHED: { until: 'resetAt', instanceWide: true, fallbackMs: HOUR_MS },
  NUMBER_TOO_NEW: { until: 'until', instanceWide: true, fallbackMs: HOUR_MS },
  NUMBER_RESTRICTED: { until: 'until', instanceWide: true, fallbackMs: 10 * MINUTE_MS },
  // O horário é o do contato: só esta mensagem espera.
  OUTSIDE_CONTACT_HOURS: { until: 'nextWindowAt', instanceWide: false, fallbackMs: HOUR_MS },
};

export function classifyFailure(error: unknown, now: Date): Failure {
  const later = (ms: number) => new Date(now.getTime() + ms);
  if (isOutreachPolicyError(error)) {
    const rule = DEFERRABLE_POLICY[error.code];
    // Número banido ou bloqueado pelo WhatsApp (hardStop): insistir agrava a sanção.
    if (!rule || error.details.hardStop === true) return { kind: 'reject', code: error.code };
    const until = dateFrom(error.details[rule.until]);
    return { kind: 'defer', code: error.code, retryAt: until && until > now ? until : later(rule.fallbackMs), instanceWide: rule.instanceWide };
  }
  if (error instanceof WebhookDeliveryError) {
    return error.code === 'INSTANCE_DISCONNECTED'
      ? { kind: 'defer', code: error.code, retryAt: later(2 * MINUTE_MS), instanceWide: true }
      : { kind: 'reject', code: error.code };
  }
  if (error instanceof RateLimitError) {
    return { kind: 'defer', code: 'RATE_LIMITED', retryAt: later(Math.max(error.retryAfterMs, 2_000)), instanceWide: true };
  }
  if (error instanceof WhatsAppTransportError) {
    const code = error.canonical?.code ?? error.code ?? 'TRANSPORT_ERROR';
    // Tempo esgotado fica de fora: a mensagem pode ter saído.
    return code === 'RATE_LIMITED' || code === 'INSTANCE_NOT_CONNECTED'
      ? { kind: 'defer', code, retryAt: later(2 * MINUTE_MS), instanceWide: true }
      : { kind: 'reject', code };
  }
  const code = (error as { code?: unknown } | null)?.code;
  // Erro com código de domínio (contato não encontrado, telefone inválido…) é definitivo; o resto pode ser passageiro.
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) ? { kind: 'reject', code } : { kind: 'unknown', code: 'UNEXPECTED' };
}

export type AcceptResult =
  | { status: 'sent'; response: Awaited<ReturnType<typeof deliverWebhookMessage>> }
  | { status: 'queued'; retryAt: Date; reason: string }
  /** O mesmo eventId já tinha sido recebido e está (ou esteve) na fila. */
  | { status: 'duplicate'; state: string; retryAt: Date | null };

const isUniqueViolation = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Empurra o que está esperando neste número para depois de `until` (o bloqueio vale para o número todo). */
async function holdInstance(instanceId: string, until: Date) {
  await prisma.whatsAppWebhookOutbox.updateMany({
    where: { instanceId, status: 'PENDING', nextAttemptAt: { lt: until } },
    data: { nextAttemptAt: until },
  });
}

/** Depois de um envio aceito, o próximo primeiro contato do número só sai passado o intervalo de ritmo. */
async function holdForPacing(tenantId: string, instanceId: string, now: Date) {
  const pending = await prisma.whatsAppWebhookOutbox.count({ where: { instanceId, status: 'PENDING' } });
  if (!pending) return;
  const { limits } = await loadOutreachSettings(tenantId);
  await holdInstance(instanceId, new Date(now.getTime() + limits.pacingSeconds * 1000));
}

const logOutcome = (event: string, message: Pick<WebhookMessage, 'tenantId' | 'instanceId'>, fields: Record<string, unknown>) => {
  // Sem telefone nem texto: só o que ajuda a entender por que a mensagem da URA saiu ou não.
  logger.info(`integrations.whatsapp.webhook.${event}`, { tenantId: message.tenantId, instanceId: message.instanceId, ...fields });
};

/**
 * Recebe uma mensagem da URA: envia agora ou guarda para depois. Lança o erro original quando a recusa é definitiva
 * (a URA recebe o mesmo status de antes).
 */
export async function acceptWebhookMessage(message: WebhookMessage, priority: number, now = new Date()): Promise<AcceptResult> {
  const { instanceId, eventKey } = message;
  const existing = await prisma.whatsAppWebhookOutbox.findUnique({
    where: { instanceId_eventKey: { instanceId, eventKey } }, select: { status: true, nextAttemptAt: true },
  });
  if (existing?.status === 'PENDING' || existing?.status === 'SENT') {
    return { status: 'duplicate', state: existing.status, retryAt: existing.status === 'PENDING' ? existing.nextAttemptAt : null };
  }
  // Recusado ou vencido antes: o pedido repetido é avaliado de novo (o texto ou a situação do número pode ter mudado).
  if (existing) await prisma.whatsAppWebhookOutbox.deleteMany({ where: { instanceId, eventKey, status: { in: ['FAILED', 'EXPIRED'] } } });

  /** Desfecho de um pedido que não ficou esperando. Nunca derruba a resposta à URA. */
  const record = async (status: 'SENT' | 'FAILED' | 'EXPIRED', code: string | null): Promise<void> => {
    try {
      await prisma.whatsAppWebhookOutbox.create({
        data: {
          tenantId: message.tenantId, instanceId, credentialId: message.credentialId, eventKey, to: message.to, text: '',
          priority, status, attempts: 1, nextAttemptAt: now, expiresAt: now, lastErrorCode: code,
        },
      });
    } catch {
      // O registro é acessório: a mensagem já saiu (ou já foi recusada) e a resposta à URA não muda.
    }
  };

  const expiresAt = new Date(now.getTime() + (TTL_MS[priority] ?? TTL_MS[PRIORITY.normal]!));
  const enqueue = async (retryAt: Date, reason: string): Promise<AcceptResult> => {
    try {
      await prisma.whatsAppWebhookOutbox.create({
        data: {
          tenantId: message.tenantId, instanceId, credentialId: message.credentialId, eventKey,
          to: message.to, text: message.text, priority, nextAttemptAt: retryAt, expiresAt, lastErrorCode: reason,
        },
      });
    } catch (error) {
      // A URA repetiu o disparo ao mesmo tempo: o primeiro já está na fila.
      if (isUniqueViolation(error)) return { status: 'duplicate', state: 'PENDING', retryAt };
      throw error;
    }
    logOutcome('queued', message, { priority, reason, retryAt: retryAt.toISOString() });
    return { status: 'queued', retryAt, reason };
  };

  // Quem chegou antes com prioridade igual ou maior sai antes: esta entra atrás, sem disputar a vez.
  const ahead = await prisma.whatsAppWebhookOutbox.findFirst({
    where: { instanceId, status: 'PENDING', priority: { gte: priority } },
    orderBy: { nextAttemptAt: 'asc' },
    select: { nextAttemptAt: true },
  });
  if (ahead) {
    const pending = await prisma.whatsAppWebhookOutbox.count({ where: { instanceId, status: 'PENDING' } });
    if (pending >= MAX_PENDING_PER_INSTANCE) {
      logOutcome('rejected', message, { priority, code: 'WEBHOOK_QUEUE_FULL' });
      await record('FAILED', 'WEBHOOK_QUEUE_FULL');
      throw new WebhookDeliveryError('WEBHOOK_QUEUE_FULL', 429, 'Há mensagens demais esperando a vez neste número. Reduza o ritmo da campanha.');
    }
    return enqueue(ahead.nextAttemptAt > now ? ahead.nextAttemptAt : now, 'QUEUE_ORDER');
  }

  try {
    const response = await deliverWebhookMessage(message);
    logOutcome('sent', message, { priority, queued: false });
    await record('SENT', null);
    await holdForPacing(message.tenantId, instanceId, now).catch(() => undefined);
    return { status: 'sent', response };
  } catch (error) {
    const failure = classifyFailure(error, now);
    if (failure.kind !== 'defer' || failure.retryAt >= expiresAt) {
      logOutcome('rejected', message, { priority, code: failure.code });
      // Só poderia sair depois da validade: conta como vencida, com o motivo que a segurou.
      await record(failure.kind === 'defer' ? 'EXPIRED' : 'FAILED', failure.code);
      throw error;
    }
    if (failure.instanceWide) await holdInstance(instanceId, failure.retryAt).catch(() => undefined);
    return enqueue(failure.retryAt, failure.code);
  }
}

type OutboxRow = {
  id: string; tenantId: string; instanceId: string; credentialId: string; eventKey: string; to: string; text: string;
  priority: number; attempts: number; expiresAt: Date; createdAt: Date;
  credential: { phoneNumber: string };
};

async function processRow(row: OutboxRow, now: Date) {
  // Reserva a vez: outra instância da API que pegar a mesma linha não envia junto.
  const claimed = await prisma.whatsAppWebhookOutbox.updateMany({
    where: { id: row.id, status: 'PENDING', attempts: row.attempts },
    data: { attempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + LEASE_MS) },
  });
  if (claimed.count !== 1) return;

  const message: WebhookMessage = {
    tenantId: row.tenantId, instanceId: row.instanceId, credentialId: row.credentialId,
    phoneNumber: row.credential.phoneNumber, to: row.to, text: row.text, eventKey: row.eventKey,
  };
  const base = { priority: row.priority, attempts: row.attempts + 1, waitedSeconds: Math.round((now.getTime() - row.createdAt.getTime()) / 1000) };
  const finish = (status: 'SENT' | 'FAILED' | 'EXPIRED', code: string | null) =>
    prisma.whatsAppWebhookOutbox.update({ where: { id: row.id }, data: { status, lastErrorCode: code, text: '' } });

  try {
    await deliverWebhookMessage(message);
    await finish('SENT', null);
    logOutcome('sent', message, { ...base, queued: true });
    await holdForPacing(row.tenantId, row.instanceId, now).catch(() => undefined);
  } catch (error) {
    const failure = classifyFailure(error, now);
    if (failure.kind === 'reject') {
      await finish('FAILED', failure.code);
      logOutcome('failed', message, { ...base, code: failure.code });
      return;
    }
    if (failure.kind === 'unknown' && row.attempts + 1 >= MAX_UNKNOWN_ATTEMPTS) {
      await finish('FAILED', failure.code);
      logger.warn('integrations.whatsapp.webhook.failed', {
        tenantId: row.tenantId, instanceId: row.instanceId, ...base, code: failure.code,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return;
    }
    const retryAt = failure.kind === 'defer' ? failure.retryAt : new Date(now.getTime() + RETRY_UNKNOWN_MS);
    if (retryAt >= row.expiresAt) {
      await finish('EXPIRED', failure.code);
      logOutcome('expired', message, { ...base, code: failure.code });
      return;
    }
    await prisma.whatsAppWebhookOutbox.update({ where: { id: row.id }, data: { nextAttemptAt: retryAt, lastErrorCode: failure.code } });
    if (failure.kind === 'defer' && failure.instanceWide) await holdInstance(row.instanceId, retryAt);
  }
}

/** Uma passada da fila: vence o que passou da validade e envia, por número, a mensagem da vez. */
export async function runWebhookOutboxTick(now = new Date()) {
  const expired = await prisma.whatsAppWebhookOutbox.updateMany({
    where: { status: 'PENDING', expiresAt: { lte: now } }, data: { status: 'EXPIRED', text: '' },
  });
  if (expired.count) logger.info('integrations.whatsapp.webhook.expired', { count: expired.count });

  const due = await prisma.whatsAppWebhookOutbox.findMany({
    where: { status: 'PENDING', nextAttemptAt: { lte: now } },
    distinct: ['instanceId'], select: { instanceId: true }, take: 100,
  });
  for (const { instanceId } of due) {
    // Uma por número a cada passada: o ritmo da política não deixaria sair duas seguidas.
    const row = await prisma.whatsAppWebhookOutbox.findFirst({
      where: { instanceId, status: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
      include: { credential: { select: { phoneNumber: true } } },
    });
    if (!row) continue;
    await processRow(row, now).catch((error: unknown) => {
      logger.warn('integrations.whatsapp.webhook.outbox_error', { instanceId, errorName: error instanceof Error ? error.name : typeof error });
    });
  }

  await prisma.whatsAppWebhookOutbox.deleteMany({
    where: { status: { not: 'PENDING' }, updatedAt: { lt: new Date(now.getTime() - KEEP_FINISHED_MS) } },
  });
}

/** Situação da fila de um número nas últimas 24 h, para a tela da integração. */
export async function webhookOutboxSummary(instanceId: string, now = new Date()) {
  const since = new Date(now.getTime() - 24 * HOUR_MS);
  const [groups, failures, next] = await Promise.all([
    prisma.whatsAppWebhookOutbox.groupBy({
      by: ['status'], where: { instanceId, OR: [{ status: 'PENDING' }, { updatedAt: { gte: since } }] }, _count: { _all: true },
    }),
    prisma.whatsAppWebhookOutbox.groupBy({
      by: ['lastErrorCode'], where: { instanceId, status: { in: ['FAILED', 'EXPIRED'] }, updatedAt: { gte: since } }, _count: { _all: true },
    }),
    prisma.whatsAppWebhookOutbox.findFirst({
      where: { instanceId, status: 'PENDING' }, orderBy: { nextAttemptAt: 'asc' }, select: { nextAttemptAt: true },
    }),
  ]);
  const count = (status: string) => groups.find((group) => group.status === status)?._count._all ?? 0;
  return {
    pending: count('PENDING'),
    sent: count('SENT'),
    failed: count('FAILED'),
    expired: count('EXPIRED'),
    nextAttemptAt: next?.nextAttemptAt.toISOString() ?? null,
    reasons: failures
      .map((group) => ({ code: group.lastErrorCode ?? 'UNKNOWN', count: group._count._all }))
      .sort((a, b) => b.count - a.count),
  };
}

/** Rotina periódica da fila (padrão dos outros workers da API). */
export const startWebhookOutboxWorker = (intervalMs: number = TICK_MS): (() => void) => {
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    void runWebhookOutboxTick()
      .catch((error: unknown) => {
        logger.warn('integrations.whatsapp.webhook.outbox_unavailable', { errorName: error instanceof Error ? error.name : typeof error });
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
};

import type { Prisma } from '@prisma/client';

import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';
import { performWhatsAppBrokerRequest } from '../whatsapp-broker-client';
import type { CapStatus } from './budget';
import { createOutreachEvents, type OutreachEventInput } from './events';
import { DEFAULT_OUTREACH_LIMITS, loadOutreachSettings, type OutreachLimits } from './settings';

/**
 * Estado de outreach de cada número em `whatsapp_instances.metadata.outreach` (sem migração).
 *
 * Escritas: SEMPRE por `jsonb_set` atômico sob um advisory lock transacional por instância (não sobrescreve outras
 * chaves de `metadata` e serializa avaliações concorrentes). Pausas só terminam pelo tempo (max de candidatos); cada
 * pausa também vira um evento em `outreach_events` com `details.pausedUntil` — se uma sincronização de instância que
 * lê-e-regrava `metadata` apagar a chave, a pausa continua valendo pelo evento.
 */

const HOUR_MS = 3_600_000;

export const HARD_STOP_REASONS = ['TEMPORARILY_BANNED', 'LOCKED', 'BANNED'] as const;
export type HardStopReason = (typeof HARD_STOP_REASONS)[number];
const HARD_STOP_SET = new Set<string>(HARD_STOP_REASONS);
const CAP_STATUSES = new Set<string>(['NONE', 'FIRST_WARNING', 'SECOND_WARNING', 'CAPPED']);

export type InstanceOutreachState = {
  firstConnectedAt: string | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  capStatus: CapStatus | null;
  quotaTotal: number | null;
  quotaUsed: number | null;
  cycleEndsAt: string | null;
  restriction: { active: boolean; endsAt: string | null; type: string | null } | null;
  hardStop: { reason: string; until: string | null } | null;
  lastFirstContactAt: string | null;
  budgetOverride: number | null;
  restrictionClearedAt: string | null;
  stateUpdatedAt: string | null;
  stateSource: string | null;
  /** Dígitos do número conectado quando o estado foi gravado; troca de número = número novo. */
  phoneNumber: string | null;
  /** Desde quando o número atual está nesta instância (reset de credenciais ou troca de número). */
  numberSince: string | null;
};

export const EMPTY_INSTANCE_STATE: InstanceOutreachState = Object.freeze({
  firstConnectedAt: null,
  pausedUntil: null,
  pauseReason: null,
  capStatus: null,
  quotaTotal: null,
  quotaUsed: null,
  cycleEndsAt: null,
  restriction: null,
  hardStop: null,
  lastFirstContactAt: null,
  budgetOverride: null,
  restrictionClearedAt: null,
  stateUpdatedAt: null,
  stateSource: null,
  phoneNumber: null,
  numberSince: null,
}) as InstanceOutreachState;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const readIso = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1_000_000_000_000 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
};

const readNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const readText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Só os dígitos do número da instância (ou `null`). */
export const normalizeInstancePhone = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\D+/g, '');
  return digits.length >= 8 ? digits : null;
};

export const toDate = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
};

export const parseInstanceOutreachState = (metadata: unknown): InstanceOutreachState => {
  const outreach = asRecord(asRecord(metadata)?.outreach);
  if (!outreach) return { ...EMPTY_INSTANCE_STATE };
  const restriction = asRecord(outreach.restriction);
  const hardStop = asRecord(outreach.hardStop);
  const capStatus = readText(outreach.capStatus);
  return {
    firstConnectedAt: readIso(outreach.firstConnectedAt),
    pausedUntil: readIso(outreach.pausedUntil),
    pauseReason: readText(outreach.pauseReason),
    capStatus: capStatus && CAP_STATUSES.has(capStatus) ? (capStatus as CapStatus) : null,
    quotaTotal: readNumber(outreach.quotaTotal),
    quotaUsed: readNumber(outreach.quotaUsed),
    cycleEndsAt: readIso(outreach.cycleEndsAt),
    restriction: restriction
      ? { active: restriction.active === true, endsAt: readIso(restriction.endsAt), type: readText(restriction.type) }
      : null,
    hardStop:
      hardStop && readText(hardStop.reason)
        ? { reason: readText(hardStop.reason) as string, until: readIso(hardStop.until) }
        : null,
    lastFirstContactAt: readIso(outreach.lastFirstContactAt),
    budgetOverride: readNumber(outreach.budgetOverride),
    restrictionClearedAt: readIso(outreach.restrictionClearedAt),
    stateUpdatedAt: readIso(outreach.stateUpdatedAt),
    stateSource: readText(outreach.stateSource),
    phoneNumber: normalizeInstancePhone(outreach.phoneNumber),
    numberSince: readIso(outreach.numberSince),
  };
};

/** Campos planos que o broker expõe (GET /instances/:id e WHATSAPP_INSTANCE_STATE). Ausente = `undefined`. */
export type BrokerInstanceSignal = {
  restrictionActive?: boolean | null;
  restrictionEndsAt?: string | null;
  restrictionType?: string | null;
  newChatCapStatus?: CapStatus | null;
  newChatQuotaTotal?: number | null;
  newChatQuotaUsed?: number | null;
  newChatCycleEndsAt?: string | null;
  banReasonCode?: number | null;
  banEndsAt?: string | null;
  firstConnectedAt?: string | null;
  lastError?: string | null;
  status?: string | null;
  connected?: boolean | null;
  /** Do InstanceView (GET /instances/:id) ou da coluna whatsapp_instances.phoneNumber. */
  phoneNumber?: string | null;
};

const SIGNAL_KEYS = [
  'restrictionActive',
  'restrictionEndsAt',
  'restrictionType',
  'newChatCapStatus',
  'newChatQuotaTotal',
  'newChatQuotaUsed',
  'newChatCycleEndsAt',
  'banReasonCode',
  'banEndsAt',
  'firstConnectedAt',
  'lastError',
  'status',
  'connected',
  'phoneNumber',
] as const;

const OUTREACH_SIGNAL_KEYS = SIGNAL_KEYS.filter(
  (key) => key !== 'status' && key !== 'connected' && key !== 'lastError' && key !== 'phoneNumber'
);

/** Aceita o corpo plano, `{ instance: {...} }` ou `{ payload: {...} }`. `null` se nenhum campo conhecido. */
export const parseBrokerInstanceSignal = (raw: unknown): BrokerInstanceSignal | null => {
  const root = asRecord(raw);
  if (!root) return null;
  const source = asRecord(root.instance) ?? asRecord(root.payload) ?? root;
  const signal: BrokerInstanceSignal = {};
  let found = false;
  for (const key of SIGNAL_KEYS) {
    if (!(key in source)) continue;
    found = true;
    const value = source[key];
    switch (key) {
      case 'restrictionActive':
      case 'connected':
        signal[key] = typeof value === 'boolean' ? value : null;
        break;
      case 'restrictionEndsAt':
      case 'newChatCycleEndsAt':
      case 'banEndsAt':
      case 'firstConnectedAt':
        signal[key] = readIso(value);
        break;
      case 'newChatQuotaTotal':
      case 'newChatQuotaUsed':
      case 'banReasonCode':
        signal[key] = readNumber(value);
        break;
      case 'newChatCapStatus': {
        const text = readText(value)?.toUpperCase() ?? null;
        signal.newChatCapStatus = text && CAP_STATUSES.has(text) ? (text as CapStatus) : null;
        break;
      }
      case 'phoneNumber':
        signal.phoneNumber = normalizeInstancePhone(value);
        break;
      default:
        signal[key] = readText(value);
    }
  }
  return found ? signal : null;
};

/** O broker (versão nova) informou algum campo de restrição/cota? Broker antigo só manda status/connected. */
export const signalHasOutreachFields = (signal: BrokerInstanceSignal): boolean =>
  OUTREACH_SIGNAL_KEYS.some((key) => key in signal);

type StateEvent = Omit<OutreachEventInput, 'tenantId' | 'instanceId'>;

const laterIso = (a: string | null, b: string | null): string | null => {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
};

const extendPause = (state: InstanceOutreachState, untilMs: number, reason: string): void => {
  const current = state.pausedUntil ? Date.parse(state.pausedUntil) : 0;
  if (!Number.isFinite(current) || untilMs > current) {
    state.pausedUntil = new Date(untilMs).toISOString();
    state.pauseReason = reason;
  }
};

/** Calcula o novo estado a partir de um sinal do broker e os eventos de auditoria das transições. */
export const computeStateTransition = ({
  prev,
  signal,
  now,
  limits,
  source,
}: {
  prev: InstanceOutreachState;
  signal: BrokerInstanceSignal;
  now: Date;
  limits: Pick<OutreachLimits, 'restrictionBufferHours'>;
  source: string;
}): { next: InstanceOutreachState; events: StateEvent[] } => {
  const next: InstanceOutreachState = {
    ...prev,
    restriction: prev.restriction ? { ...prev.restriction } : null,
    hardStop: prev.hardStop ? { ...prev.hardStop } : null,
  };
  const events: StateEvent[] = [];
  const nowMs = now.getTime();
  const bufferMs = limits.restrictionBufferHours * HOUR_MS;

  // Bloqueios de login (402/403/406): param TODOS os envios.
  const lastError = signal.lastError ? signal.lastError.toUpperCase() : signal.lastError;
  if (lastError && HARD_STOP_SET.has(lastError)) {
    const until = lastError === 'TEMPORARILY_BANNED' ? signal.banEndsAt ?? null : null;
    if (!prev.hardStop || prev.hardStop.reason !== lastError || prev.hardStop.until !== until) {
      next.hardStop = { reason: lastError, until };
      if (!prev.hardStop || prev.hardStop.reason !== lastError) {
        events.push({
          type: 'RESTRICTION_DETECTED',
          code: lastError,
          details: { until, banReasonCode: signal.banReasonCode ?? null, source },
        });
      }
    }
  } else if (prev.hardStop && signal.connected === true) {
    // Conectou sem erro de bloqueio (com ou sem `lastError` no sinal): o login passou, a conta voltou.
    next.hardStop = null;
    next.restrictionClearedAt = now.toISOString();
    events.push({ type: 'RESTRICTION_CLEARED', code: prev.hardStop.reason, details: { source } });
  }

  // Restrição de contato (reachout timelock): pausa primeiros contatos até o fim + folga.
  if (signal.restrictionActive === true) {
    const endsAt = signal.restrictionEndsAt ?? null;
    next.restriction = { active: true, endsAt, type: signal.restrictionType ?? prev.restriction?.type ?? null };
    if (endsAt) extendPause(next, Date.parse(endsAt) + bufferMs, 'REACHOUT_TIMELOCK');
    if (!prev.restriction?.active) {
      events.push({
        type: 'RESTRICTION_DETECTED',
        code: 'REACHOUT_TIMELOCK',
        details: { endsAt, type: next.restriction.type, pausedUntil: next.pausedUntil, source },
      });
    }
  } else if (signal.restrictionActive === false) {
    if (prev.restriction?.active) {
      extendPause(next, nowMs + bufferMs, 'RESTRICTION_COOLDOWN');
      next.restrictionClearedAt = now.toISOString();
      events.push({
        type: 'RESTRICTION_CLEARED',
        code: 'REACHOUT_TIMELOCK',
        details: { pausedUntil: next.pausedUntil, source },
      });
    }
    next.restriction = { active: false, endsAt: null, type: null };
  }

  // Cota de conversas novas.
  if (signal.newChatQuotaTotal !== undefined) next.quotaTotal = signal.newChatQuotaTotal;
  if (signal.newChatQuotaUsed !== undefined) next.quotaUsed = signal.newChatQuotaUsed;
  if (signal.newChatCycleEndsAt !== undefined) next.cycleEndsAt = signal.newChatCycleEndsAt;
  if (signal.newChatCapStatus !== undefined) {
    next.capStatus = signal.newChatCapStatus;
    const status = signal.newChatCapStatus;
    if (status && status !== 'NONE' && status !== prev.capStatus) {
      const blocking = status === 'SECOND_WARNING' || status === 'CAPPED';
      events.push({
        type: 'CAP_WARNING',
        code: status,
        details: {
          quotaTotal: next.quotaTotal,
          quotaUsed: next.quotaUsed,
          cycleEndsAt: next.cycleEndsAt,
          ...(blocking ? { pausedUntil: next.cycleEndsAt ?? new Date(nowMs + bufferMs).toISOString() } : {}),
          source,
        },
      });
    }
  }

  // Número novo (reset de credenciais ou outro chip): a rampa e o "número novo" recomeçam, e o histórico de
  // mensagens do número anterior não conta. O broker zera firstConnectedAt no reset e grava um valor novo na
  // próxima conexão: o valor informado SEMPRE substitui o guardado (null inclusive).
  //
  // Decisão (docs/outreach-guardrails.md, seção 7): uma data MAIS ANTIGA que a guardada, sem troca de número, também
  // é aceita. Pelo contrato do broker (apps/whatsapp-broker/README.md) a data é gravada uma vez por vínculo, sobrevive
  // a restart e só muda passando por null (logout/wipe), então ela só "volta no tempo" quando: (a) o valor guardado
  // aqui era uma estimativa nossa ("agora" carimbado sem dado do broker) — o broker sabe mais; (b) restauração do
  // meta.json do mesmo vínculo — é o valor verdadeiro; (c) um WHATSAPP_INSTANCE_STATE antigo entregue depois de uma
  // leitura de GET /instances/:id — transitório: a fila do broker é ordenada (o null do reset e a data nova vêm
  // logo atrás) e, antes de um primeiro contato, o estado com mais de 60 s é relido no broker; o ritmo (90 s)
  // limita a no máximo um envio nessa janela. Com troca de número detectada, uma data anterior a "agora" é tratada
  // como suspeita (pode ser de um evento do vínculo anterior) e a contagem começa agora.
  const signalPhone = signal.phoneNumber ? normalizeInstancePhone(signal.phoneNumber) : null;
  const numberChanged = Boolean(signalPhone && prev.phoneNumber && prev.phoneNumber !== signalPhone);
  if (signalPhone) next.phoneNumber = signalPhone;
  if (numberChanged) {
    // Sem a data da nova conexão (ou com uma anterior à troca), conta a partir de agora — conservador.
    const reported = signal.firstConnectedAt ? Date.parse(signal.firstConnectedAt) : Number.NaN;
    next.firstConnectedAt = Number.isFinite(reported) && reported > nowMs ? (signal.firstConnectedAt as string) : now.toISOString();
    next.numberSince = now.toISOString();
    next.lastFirstContactAt = null;
  } else if (signal.firstConnectedAt !== undefined) {
    if (signal.firstConnectedAt === null) {
      if (prev.firstConnectedAt) next.numberSince = now.toISOString();
      next.firstConnectedAt = null;
    } else {
      next.firstConnectedAt = signal.firstConnectedAt;
    }
  }

  // Só conta como "estado conhecido" (fail-closed do primeiro contato) se o broker informou campos de outreach:
  // um broker antigo que só devolve status/connected não prova que o número está livre de restrições.
  if (signalHasOutreachFields(signal)) {
    next.stateUpdatedAt = now.toISOString();
    next.stateSource = source;
  }
  return { next, events };
};

export type EffectivePause = { until: Date | null; reason: string };

/** Pausa vigente de PRIMEIROS contatos (checagem 8). `until: null` = sem previsão. */
export const resolveFirstContactPause = ({
  state,
  now,
  limits,
  extra = [],
}: {
  state: InstanceOutreachState;
  now: Date;
  limits: Pick<OutreachLimits, 'restrictionBufferHours'>;
  extra?: ReadonlyArray<EffectivePause>;
}): EffectivePause | null => {
  const nowMs = now.getTime();
  const candidates: EffectivePause[] = [...extra];
  const pausedUntil = toDate(state.pausedUntil);
  if (pausedUntil) candidates.push({ until: pausedUntil, reason: state.pauseReason ?? 'PAUSED' });
  if (state.restriction?.active) {
    const endsAt = toDate(state.restriction.endsAt);
    candidates.push({
      until: endsAt ? new Date(endsAt.getTime() + limits.restrictionBufferHours * HOUR_MS) : null,
      reason: 'REACHOUT_TIMELOCK',
    });
  }
  if (state.capStatus === 'SECOND_WARNING' || state.capStatus === 'CAPPED') {
    candidates.push({
      until: toDate(state.cycleEndsAt),
      reason: state.capStatus === 'CAPPED' ? 'NEW_CHAT_CAPPED' : 'NEW_CHAT_CAP_SECOND_WARNING',
    });
  }
  const active = candidates.filter((candidate) => candidate.until === null || candidate.until.getTime() > nowMs);
  if (!active.length) return null;
  const indefinite = active.find((candidate) => candidate.until === null);
  if (indefinite) return indefinite;
  return active.reduce((best, candidate) =>
    (candidate.until?.getTime() ?? 0) > (best.until?.getTime() ?? 0) ? candidate : best
  );
};

/** Bloqueio total (checagem 7) vigente: TEMPORARILY_BANNED até `until`; LOCKED/BANNED até o broker liberar. */
export const resolveHardStop = (state: InstanceOutreachState, now: Date): { reason: string; until: Date | null } | null => {
  if (!state.hardStop) return null;
  const until = toDate(state.hardStop.until);
  if (until && until.getTime() <= now.getTime()) return null;
  return { reason: state.hardStop.reason, until };
};

/* ------------------------------------------------------------------------------------------------
 * Persistência
 * ---------------------------------------------------------------------------------------------- */

type LockedClient = Prisma.TransactionClient;

export const instanceLockKey = (instanceId: string): string => `outreach:instance:${instanceId}`;

/** Executa `fn` numa transação com advisory lock por instância (libera no COMMIT/ROLLBACK). */
export const withInstanceLock = async <T>(instanceId: string, fn: (tx: LockedClient) => Promise<T>): Promise<T> =>
  prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${instanceLockKey(instanceId)}))) AS l`;
      return fn(tx);
    },
    { maxWait: 5_000, timeout: 15_000 }
  );

/** Mescla `patch` em metadata.outreach com SQL atômico (sem ler-e-regravar o JSON inteiro). */
export const patchInstanceOutreachState = async (
  client: Pick<LockedClient, '$executeRaw'>,
  tenantId: string,
  instanceId: string,
  patch: Partial<InstanceOutreachState>
): Promise<void> => {
  await client.$executeRaw`
    UPDATE "whatsapp_instances"
    SET "metadata" = jsonb_set(
      CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" ELSE '{}'::jsonb END,
      '{outreach}',
      (CASE WHEN jsonb_typeof("metadata"->'outreach') = 'object' THEN "metadata"->'outreach' ELSE '{}'::jsonb END)
        || ${JSON.stringify(patch)}::jsonb,
      true
    )
    WHERE "id" = ${instanceId} AND "tenantId" = ${tenantId}
  `;
};

/** Estado (metadata.outreach) e número da coluna `phoneNumber` da instância, numa leitura só, sob o lock. */
const readInstanceLocked = async (tx: LockedClient, tenantId: string, instanceId: string) => {
  const instance = await tx.whatsAppInstance.findFirst({
    where: { id: instanceId, tenantId },
    select: { metadata: true, phoneNumber: true },
  });
  return instance
    ? { state: parseInstanceOutreachState(instance.metadata), rowPhone: normalizeInstancePhone(instance.phoneNumber ?? null) }
    : null;
};

const readStateLocked = async (tx: LockedClient, tenantId: string, instanceId: string) =>
  (await readInstanceLocked(tx, tenantId, instanceId))?.state ?? null;

const loadLimits = async (tenantId: string, limits?: OutreachLimits): Promise<OutreachLimits> => {
  if (limits) return limits;
  try {
    return (await loadOutreachSettings(tenantId)).limits;
  } catch {
    return DEFAULT_OUTREACH_LIMITS;
  }
};

/** Aplica um sinal do broker (webhook WHATSAPP_INSTANCE_STATE ou leitura de GET /instances/:id). */
export const applyInstanceStateSignal = async ({
  tenantId,
  instanceId,
  signal,
  source,
  now = new Date(),
  limits,
}: {
  tenantId: string;
  instanceId: string;
  signal: BrokerInstanceSignal;
  source: string;
  now?: Date;
  limits?: OutreachLimits;
}): Promise<{ state: InstanceOutreachState; events: StateEvent[] } | null> => {
  const resolvedLimits = await loadLimits(tenantId, limits);
  return withInstanceLock(instanceId, async (tx) => {
    const row = await readInstanceLocked(tx, tenantId, instanceId);
    if (!row) return null;
    const prev = row.state;
    // WHATSAPP_INSTANCE_STATE sem o número: usa a coluna da instância (mantida pela sincronização), já lida acima.
    const effectiveSignal = signal.phoneNumber === undefined ? { ...signal, phoneNumber: row.rowPhone } : signal;
    const { next, events } = computeStateTransition({ prev, signal: effectiveSignal, now, limits: resolvedLimits, source });
    await patchInstanceOutreachState(tx, tenantId, instanceId, next);
    await createOutreachEvents(
      tx,
      events.map((event) => ({ ...event, tenantId, instanceId }))
    );
    return { state: next, events };
  });
};

/**
 * Ack com erro 463 (conta com restrição de contato): pausa primeiros contatos por 24 h (folga configurável) até um
 * WHATSAPP_INSTANCE_STATE com o timelock refinar. Acks 463 em rajada geram UM evento (deduplicado por 1 h).
 */
export const handleRestrictedAck = async ({
  tenantId,
  instanceId,
  messageId,
  errorText,
  now = new Date(),
  limits,
}: {
  tenantId: string;
  instanceId: string;
  messageId?: string | null;
  errorText?: string | null;
  now?: Date;
  limits?: OutreachLimits;
}): Promise<{ paused: boolean; pausedUntil: string | null; deduplicated: boolean }> => {
  const resolvedLimits = await loadLimits(tenantId, limits);
  const bufferMs = resolvedLimits.restrictionBufferHours * HOUR_MS;
  return withInstanceLock(instanceId, async (tx) => {
    const prev = await readStateLocked(tx, tenantId, instanceId);
    if (!prev) return { paused: false, pausedUntil: null, deduplicated: false };
    const candidate = now.getTime() + bufferMs;
    const current = prev.pausedUntil ? Date.parse(prev.pausedUntil) : 0;
    if (prev.pauseReason === 'REACHOUT_RESTRICTED_463' && current >= candidate - HOUR_MS) {
      return { paused: true, pausedUntil: prev.pausedUntil, deduplicated: true };
    }
    const next = { ...prev };
    extendPause(next, candidate, 'REACHOUT_RESTRICTED_463');
    await patchInstanceOutreachState(tx, tenantId, instanceId, {
      pausedUntil: next.pausedUntil,
      pauseReason: next.pauseReason,
    });
    await createOutreachEvents(tx, [
      {
        tenantId,
        instanceId,
        messageId: messageId ?? null,
        type: 'RESTRICTION_DETECTED',
        code: '463',
        details: { pausedUntil: new Date(candidate).toISOString(), errorText: errorText ?? null, source: 'ack_463' },
      },
    ]);
    return { paused: true, pausedUntil: next.pausedUntil, deduplicated: false };
  });
};

/** Pausa de saúde (taxa de resposta baixa / possível bloqueio), gravada no estado e na auditoria. */
export const persistHealthPause = async ({
  tenantId,
  instanceId,
  reason,
  until,
  details,
}: {
  tenantId: string;
  instanceId: string;
  reason: 'LOW_REPLY_RATE' | 'POSSIBLE_BLOCK';
  until: Date;
  details: Record<string, unknown>;
}): Promise<void> => {
  await withInstanceLock(instanceId, async (tx) => {
    const prev = await readStateLocked(tx, tenantId, instanceId);
    if (!prev) return;
    const next = { ...prev };
    extendPause(next, until.getTime(), reason);
    await patchInstanceOutreachState(tx, tenantId, instanceId, {
      pausedUntil: next.pausedUntil,
      pauseReason: next.pauseReason,
    });
    await createOutreachEvents(tx, [
      {
        tenantId,
        instanceId,
        type: 'CAP_WARNING',
        code: `HEALTH_${reason}`,
        details: { ...details, pausedUntil: until.toISOString() },
      },
    ]);
  });
};

/* ------------------------------------------------------------------------------------------------
 * Leitura no broker (GET /instances/:id) — usada na avaliação de primeiros contatos
 * ---------------------------------------------------------------------------------------------- */

export type BrokerInstanceFetcher = (brokerId: string, timeoutMs: number) => Promise<unknown>;

export const defaultBrokerInstanceFetcher: BrokerInstanceFetcher = (brokerId, timeoutMs) =>
  performWhatsAppBrokerRequest<unknown>(`/instances/${encodeURIComponent(brokerId)}`, { method: 'GET' }, { timeoutMs });

export const BROKER_STATE_TIMEOUT_MS = (() => {
  const parsed = Number.parseInt(process.env.OUTREACH_BROKER_STATE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10_000) : 1_500;
})();

/** Estado lido há menos que isso não é relido no broker. */
export const BROKER_STATE_FRESH_MS = 60_000;

export const refreshInstanceStateFromBroker = async ({
  tenantId,
  instanceId,
  brokerId,
  now,
  limits,
  fetcher = defaultBrokerInstanceFetcher,
  timeoutMs = BROKER_STATE_TIMEOUT_MS,
}: {
  tenantId: string;
  instanceId: string;
  brokerId: string;
  now: Date;
  limits: OutreachLimits;
  fetcher?: BrokerInstanceFetcher;
  timeoutMs?: number;
}): Promise<{ ok: true; state: InstanceOutreachState } | { ok: false; reason: string }> => {
  let raw: unknown;
  try {
    raw = await fetcher(brokerId, timeoutMs);
  } catch (error) {
    logger.warn('outreach.instance_state.broker_unreachable', {
      tenantId,
      instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reason: 'BROKER_UNREACHABLE' };
  }
  const signal = parseBrokerInstanceSignal(raw);
  if (!signal) return { ok: false, reason: 'BROKER_STATE_INVALID' };
  const applied = await applyInstanceStateSignal({
    tenantId,
    instanceId,
    signal,
    source: 'broker_refresh',
    now,
    limits,
  });
  return applied ? { ok: true, state: applied.state } : { ok: false, reason: 'INSTANCE_NOT_FOUND' };
};

export const latestIso = laterIso;

/**
 * Sinais da conta no WhatsApp que a API usa para frear envios (restrição de contato, cota de conversas novas e
 * banimentos no login). Todos os campos expostos são PLANOS: vão no InstanceView (a API trata objetos aninhados
 * com `id`/`status` como outra instância) e no webhook WHATSAPP_INSTANCE_STATE.
 *
 * Fontes no Baileys 7.0.0-rc14:
 * - `connection.update.reachoutTimeLock` `{ isActive, timeEnforcementEnds?: Date, enforcementType }`, emitido pela
 *   notificação do servidor e por `sock.fetchAccountReachoutTimelock()` (que também devolve o mesmo objeto);
 * - `message-capping.update` e `sock.fetchNewChatMessageCap()` (este só devolve, não emite):
 *   `{ total_quota, used_quota, cycle_start_timestamp, cycle_end_timestamp, capping_status, … }` (GraphQL cru);
 * - fechamento com `Boom('Connection Failure', { statusCode: reason, data: node.attrs })`: 402 traz `code`
 *   (101–106) e `expire` (segundos) como texto em `error.data`.
 */

export const NEW_CHAT_CAP_STATUSES = ['NONE', 'FIRST_WARNING', 'SECOND_WARNING', 'CAPPED'] as const;
export type NewChatCapStatus = (typeof NEW_CHAT_CAP_STATUSES)[number];

/** Falhas de login que bloqueiam a conta: nenhuma reconexão automática. */
export const HARD_STOPS = ['TEMPORARILY_BANNED', 'LOCKED', 'BANNED'] as const;
export type HardStop = (typeof HARD_STOPS)[number];

/** Campos expostos à API (InstanceView e WHATSAPP_INSTANCE_STATE). */
export type AccountSignals = {
  restrictionActive: boolean;
  restrictionEndsAt: string | null;
  restrictionType: string | null;
  newChatCapStatus: NewChatCapStatus | null;
  newChatQuotaTotal: number | null;
  newChatQuotaUsed: number | null;
  newChatCycleEndsAt: string | null;
  banReasonCode: number | null;
  banEndsAt: string | null;
};

/** O que fica em meta.json: os sinais + o bloqueio de login (sobrevivem a um restart do broker). */
export type AccountState = AccountSignals & {
  hardStop: HardStop | null;
  /** Antes disso o broker não sobe a sessão sozinho (boot) nem sob demanda (status/QR). */
  retryNotBefore: string | null;
};

export const EMPTY_ACCOUNT_STATE: Readonly<AccountState> = Object.freeze({
  restrictionActive: false,
  restrictionEndsAt: null,
  restrictionType: null,
  newChatCapStatus: null,
  newChatQuotaTotal: null,
  newChatQuotaUsed: null,
  newChatCycleEndsAt: null,
  banReasonCode: null,
  banEndsAt: null,
  hardStop: null,
  retryNotBefore: null,
});

export const ACCOUNT_SIGNAL_KEYS = [
  'restrictionActive',
  'restrictionEndsAt',
  'restrictionType',
  'newChatCapStatus',
  'newChatQuotaTotal',
  'newChatQuotaUsed',
  'newChatCycleEndsAt',
  'banReasonCode',
  'banEndsAt',
] as const satisfies readonly (keyof AccountSignals)[];

export const pickAccountSignals = (state: AccountSignals): AccountSignals => {
  const signals = {} as Record<keyof AccountSignals, unknown>;
  for (const key of ACCOUNT_SIGNAL_KEYS) signals[key] = state[key];
  return signals as AccountSignals;
};

export const sameAccountState = (a: AccountState, b: AccountState): boolean =>
  (Object.keys(EMPTY_ACCOUNT_STATE) as (keyof AccountState)[]).every((key) => a[key] === b[key]);

/** Sem expiração informada, o WhatsApp Web considera a restrição ativa por mais 60 s (a API soma a margem dela). */
export const DEFAULT_TIMELOCK_MS = 60_000;
/** 402 sem `expire`: segura reconexões por 1 h. */
export const TEMP_BAN_FALLBACK_MS = 60 * 60_000;
/** 403/406: nunca reconecta sozinho; tentativa sob demanda (assistente de QR) no máximo a cada 10 min. */
export const HARD_STOP_LAZY_RETRY_MS = 10 * 60_000;

export const TEMP_BANNED_STATUS = 402;
export const LOCKED_STATUS = 403;
export const BANNED_STATUS = 406;

export const hardStopForStatus = (statusCode: number | undefined): HardStop | null => {
  switch (statusCode) {
    case TEMP_BANNED_STATUS:
      return 'TEMPORARILY_BANNED';
    case LOCKED_STATUS:
      return 'LOCKED';
    case BANNED_STATUS:
      return 'BANNED';
    default:
      return null;
  }
};

/** Número finito a partir de number ou texto numérico (o GraphQL do WhatsApp manda os dois). */
export const toFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

/** Epoch em segundos (ou ms, se ≥ 1e12), Date ou ISO → epoch ms. Zero, vazio ou inválido → null. */
export const toEpochMs = (value: unknown): number | null => {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : time;
  }
  const numeric = toFiniteNumber(value);
  if (numeric !== null) {
    if (numeric <= 0) return null;
    return numeric >= 1e12 ? numeric : numeric * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

const toIso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/**
 * `reachoutTimeLock` → campos de restrição. Ativa sem expiração: mantém a estimativa atual se ainda estiver no
 * futuro (o fetch emite o evento e devolve o mesmo objeto; sem isso cada um geraria um "agora+60s" diferente),
 * senão agora+60s.
 */
export const signalsFromTimelock = (
  current: AccountSignals,
  lock: unknown,
  nowMs: number,
): Pick<AccountSignals, 'restrictionActive' | 'restrictionEndsAt' | 'restrictionType'> | null => {
  if (!lock || typeof lock !== 'object') return null;
  const record = lock as { isActive?: unknown; timeEnforcementEnds?: unknown; enforcementType?: unknown };
  if (!record.isActive) return { restrictionActive: false, restrictionEndsAt: null, restrictionType: null };

  let endsAt = toIso(toEpochMs(record.timeEnforcementEnds));
  if (!endsAt) {
    const currentEnds = current.restrictionActive && current.restrictionEndsAt ? Date.parse(current.restrictionEndsAt) : NaN;
    endsAt = Number.isFinite(currentEnds) && currentEnds > nowMs ? current.restrictionEndsAt : toIso(nowMs + DEFAULT_TIMELOCK_MS);
  }
  const type = typeof record.enforcementType === 'string' && record.enforcementType.trim() ? record.enforcementType.trim() : null;
  return { restrictionActive: true, restrictionEndsAt: endsAt, restrictionType: type };
};

type NewChatSignals = Pick<AccountSignals, 'newChatCapStatus' | 'newChatQuotaTotal' | 'newChatQuotaUsed' | 'newChatCycleEndsAt'>;

/**
 * `NewChatMessageCapInfo` (evento ou fetch) → campos da cota. Só os campos presentes no payload mudam
 * (a notificação pode vir parcial); `null` explícito limpa.
 */
export const signalsFromCapInfo = (info: unknown): Partial<NewChatSignals> | null => {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
  const record = info as Record<string, unknown>;
  const patch: Partial<NewChatSignals> = {};
  if (record.total_quota !== undefined) patch.newChatQuotaTotal = toFiniteNumber(record.total_quota);
  if (record.used_quota !== undefined) patch.newChatQuotaUsed = toFiniteNumber(record.used_quota);
  if (record.cycle_end_timestamp !== undefined) patch.newChatCycleEndsAt = toIso(toEpochMs(record.cycle_end_timestamp));
  if (record.capping_status !== undefined) {
    const status = typeof record.capping_status === 'string' ? record.capping_status.trim().toUpperCase() : '';
    patch.newChatCapStatus = (NEW_CHAT_CAP_STATUSES as readonly string[]).includes(status) ? (status as NewChatCapStatus) : null;
  }
  return Object.keys(patch).length > 0 ? patch : null;
};

export type FailureDetails = { code: number | null; expire: number | null };

/**
 * `code` e `expire` do nó `<failure>` (em `error.data` do Boom; `data.attrs` cobre o formato de stream:error).
 */
export const failureDetailsOf = (error: unknown): FailureDetails => {
  const data = (error as { data?: unknown } | null | undefined)?.data;
  if (!data || typeof data !== 'object') return { code: null, expire: null };
  const record = data as Record<string, unknown>;
  const attrs = record.attrs && typeof record.attrs === 'object' ? (record.attrs as Record<string, unknown>) : {};
  const code = toFiniteNumber(record.code ?? attrs.code);
  const expire = toFiniteNumber(record.expire ?? attrs.expire);
  return { code: code === null ? null : Math.trunc(code), expire: expire !== null && expire > 0 ? expire : null };
};

/**
 * Fim do banimento temporário. `expire` é a duração em segundos (como no whatsmeow); um valor com cara de epoch
 * (≥ 1e9, ~31 anos) é tratado como instante absoluto.
 */
export const banEndsAtFrom = (expire: number | null, nowMs: number): string | null => {
  if (expire === null) return null;
  return new Date(expire >= 1e9 ? expire * 1000 : nowMs + expire * 1000).toISOString();
};

/** Erro 463 num ack (NACK do servidor). No rc14: `messageStubParameters: ['463', 'Your account has been restricted']`. */
export const REACHOUT_ACK_ERROR = '463';
export const ACCOUNT_RESTRICTED_TEXT = 'Your account has been restricted';

export const reachoutAckErrorOf = (update: unknown): { error: typeof REACHOUT_ACK_ERROR; errorText: string } | null => {
  if (!update || typeof update !== 'object') return null;
  const params = (update as { messageStubParameters?: unknown }).messageStubParameters;
  if (!Array.isArray(params) || String(params[0] ?? '').trim() !== REACHOUT_ACK_ERROR) return null;
  const text = typeof params[1] === 'string' && params[1].trim() ? params[1].trim() : ACCOUNT_RESTRICTED_TEXT;
  return { error: REACHOUT_ACK_ERROR, errorText: text };
};

export class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label}: sem resposta em ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** Rejeita se `task` não terminar em `ms`; erros síncronos de `task` viram rejeição. */
export const withTimeout = <T>(task: () => Promise<T>, ms: number, label: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
    timer.unref?.();
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });

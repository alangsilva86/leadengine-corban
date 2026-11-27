import {
  DisconnectReason,
  makeCacheableSignalKeyStore,
  type AnyMessageContent,
  type BaileysEventMap,
  type ConnectionState,
  type SignalDataSet,
  type UserFacingSocketConfig,
  type WAMessage,
  type WAMessageKey,
  type WAMessageUpdate,
  type WASocket,
  type WAVersion,
  type proto,
} from 'baileys';
import type { Logger } from 'pino';

import { BrokerError } from '../errors.js';
import { isIgnoredChat, normalizeUserJid, toDigits } from '../messages/jid.js';
import {
  BANNED_STATUS,
  banEndsAtFrom,
  EMPTY_ACCOUNT_STATE,
  failureDetailsOf,
  HARD_STOP_LAZY_RETRY_MS,
  hardStopForStatus,
  pickAccountSignals,
  reachoutAckErrorOf,
  sameAccountState,
  signalsFromCapInfo,
  signalsFromTimelock,
  TEMP_BAN_FALLBACK_MS,
  TEMP_BANNED_STATUS,
  withTimeout,
  type AccountSignals,
  type AccountState,
  type FailureDetails,
  type HardStop,
} from './account-signals.js';
import { credsFingerprint, isPaired, SignalKeyCache, type FileAuthState } from './auth-state.js';
import type { InstanceMeta } from './registry.js';

export type SessionStatus = 'connected' | 'connecting' | 'disconnected' | 'qr_required';

/** Parte do socket do Baileys usada pelo broker (permite trocar por um fake nos testes). */
export type BrokerSocket = Pick<
  WASocket,
  | 'ev'
  | 'ws'
  | 'user'
  | 'logout'
  | 'end'
  | 'sendMessage'
  | 'onWhatsApp'
  | 'requestPairingCode'
  | 'signalRepository'
  | 'fetchAccountReachoutTimelock'
  | 'fetchNewChatMessageCap'
>;

export type SocketFactory = (config: UserFacingSocketConfig) => BrokerSocket;

export type SessionHooks = {
  onMessagesUpsert: (session: WhatsAppSession, event: BaileysEventMap['messages.upsert']) => Promise<void>;
  onMessagesUpdate: (session: WhatsAppSession, updates: WAMessageUpdate[]) => Promise<void>;
  /** Status, lastError ou sinais da conta podem ter mudado (chamado à vontade: quem recebe deduplica). */
  onStateChange: (session: WhatsAppSession) => void;
  /** `meta` mudou (firstConnectedAt, accountState) e precisa ir para o disco. */
  persistMeta: (session: WhatsAppSession) => Promise<void>;
};

export type SessionDeps = {
  meta: InstanceMeta;
  authDir: string;
  logger: Logger;
  baileysLogger: Logger;
  browser: [string, string, string];
  createSocket: SocketFactory;
  loadAuthState: (dir: string) => Promise<FileAuthState>;
  wipeAuthDir: () => Promise<void>;
  resolveVersion: () => Promise<WAVersion>;
  renderQr: (qr: string) => Promise<string>;
  hooks: SessionHooks;
  now?: () => number;
  random?: () => number;
};

/** O que fazer quando a conexão fecha, a partir do código do Boom (`lastDisconnect.error.output.statusCode`). */
export type CloseAction = 'restart' | 'reconnect' | 'wipe' | 'stop';

export const decideCloseAction = (statusCode: number | undefined, paired: boolean): CloseAction => {
  switch (statusCode) {
    // Logo após ler o QR o WhatsApp pede para reiniciar o socket: reconecta na hora, com as mesmas credenciais.
    case DisconnectReason.restartRequired:
      return 'restart';
    // Aparelho removido no celular ou cliente incompatível: credenciais não servem mais.
    case DisconnectReason.loggedOut:
    case DisconnectReason.multideviceMismatch:
      return 'wipe';
    // Outra conexão assumiu estas credenciais, ou a conta foi banida (402 temporário, 403 bloqueada, 406
    // banida): não insistir. As credenciais ficam (o 402 passa; 403/406 podem ser revertidos no celular).
    case DisconnectReason.connectionReplaced:
    case TEMP_BANNED_STATUS:
    case DisconnectReason.forbidden:
    case BANNED_STATUS:
      return 'stop';
    default:
      // 408 sem pareamento = QRs esgotados; a próxima leitura de QR reinicia sob demanda.
      // Demais quedas (428, 408 com sessão, 503…) só reconectam se já houver aparelho pareado.
      // 500 ("badSession") NÃO apaga credenciais: o Baileys usa 500 para todo stream:error sem código e para
      // qualquer Boom interno sem status — quase sempre transitório. Apagar exigiria um novo QR (e um novo
      // aparelho vinculado) por uma falha passageira. Quedas 500 seguidas param em BAD_SESSION (ver
      // MAX_BAD_SESSION_RETRIES), mantendo as credenciais.
      return paired ? 'reconnect' : 'stop';
  }
};

export const statusCodeOf = (error: unknown): number | undefined => {
  const code = (error as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode;
  return typeof code === 'number' ? code : undefined;
};

const DISCONNECT_NAMES = new Map<number, string>([
  [DisconnectReason.connectionClosed, 'connectionClosed'],
  [DisconnectReason.timedOut, 'timedOut/connectionLost'],
  [DisconnectReason.connectionReplaced, 'connectionReplaced'],
  [DisconnectReason.loggedOut, 'loggedOut'],
  [DisconnectReason.badSession, 'badSession'],
  [DisconnectReason.restartRequired, 'restartRequired'],
  [DisconnectReason.multideviceMismatch, 'multideviceMismatch'],
  [TEMP_BANNED_STATUS, 'temporarilyBanned'],
  [DisconnectReason.forbidden, 'forbidden/locked'],
  [BANNED_STATUS, 'banned'],
  [DisconnectReason.unavailableService, 'unavailableService'],
]);

export const describeDisconnect = (statusCode: number | undefined): string =>
  statusCode === undefined ? 'unknown' : `${DISCONNECT_NAMES.get(statusCode) ?? 'error'} (${statusCode})`;

/**
 * Código acionável da última falha, exposto em `lastError` no status da instância (a API ignora o campo;
 * serve para diagnóstico e para o suporte).
 */
export type SessionErrorCode =
  | 'PASSKEY_REQUIRED'
  | 'LOGGED_OUT'
  | 'BAD_SESSION'
  | 'CONNECTION_REPLACED'
  | 'QR_EXPIRED'
  | 'START_FAILED'
  | HardStop;

export const errorCodeForClose = (statusCode: number | undefined, paired: boolean): SessionErrorCode | null => {
  const hardStop = hardStopForStatus(statusCode);
  if (hardStop) return hardStop;
  switch (statusCode) {
    case DisconnectReason.loggedOut:
      return 'LOGGED_OUT';
    case DisconnectReason.badSession:
    case DisconnectReason.multideviceMismatch:
      return 'BAD_SESSION';
    case DisconnectReason.connectionReplaced:
      return 'CONNECTION_REPLACED';
    case DisconnectReason.timedOut:
      return paired ? null : 'QR_EXPIRED';
    default:
      return null;
  }
};

type FrameNode = { tag?: unknown; attrs?: Record<string, unknown>; content?: unknown };

/**
 * Desde 30/06/2026 o WhatsApp pode exigir confirmação por passkey ao vincular um aparelho; o Baileys não
 * implementa esse passo (issues #2672/#2886) e o vínculo fica pendurado até cair. O servidor anuncia o passo
 * com um nó `passkey_*` (ex.: `passkey_prologue_request`): procuramos qualquer tag/atributo com "passkey".
 */
export const frameMentionsPasskey = (frame: unknown, depth = 0): boolean => {
  if (!frame || typeof frame !== 'object' || depth > 4) return false;
  const node = frame as FrameNode;
  if (typeof node.tag === 'string' && node.tag.toLowerCase().includes('passkey')) return true;
  if (node.attrs && typeof node.attrs === 'object') {
    for (const [key, value] of Object.entries(node.attrs)) {
      if (key.toLowerCase().includes('passkey') || (typeof value === 'string' && value.toLowerCase().includes('passkey'))) {
        return true;
      }
    }
  }
  return Array.isArray(node.content) && node.content.some((child) => frameMentionsPasskey(child, depth + 1));
};

export const FIRST_QR_TTL_MS = 60_000;
/** Quedas 500 seguidas (sem nenhum `open` entre elas) antes de parar de reconectar. */
export const MAX_BAD_SESSION_RETRIES = 3;
/** 515 seguidos reiniciados na hora (sem `open` entre eles); depois disso, com backoff, para não girar em loop. */
export const MAX_IMMEDIATE_RESTARTS = 2;
export const NEXT_QR_TTL_MS = 20_000;
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
const RECENT_MESSAGES_LIMIT = 500;
/** Consulta da cota de conversas novas enquanto conectado (e da restrição, se ativa). */
export const ACCOUNT_POLL_INTERVAL_MS = 30 * 60_000;
/** Teto para cada consulta de sinais da conta: nunca pode travar a sessão. */
export const ACCOUNT_FETCH_TIMEOUT_MS = 15_000;

/** Atraso da n-ésima reconexão (n ≥ 1): 1s, 2s, 4s… até 30s, com jitter de ±20%. */
export const reconnectDelayMs = (attempt: number, random: () => number = Math.random): number => {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = 0.8 + random() * 0.4;
  return Math.min(RECONNECT_MAX_MS, Math.round(base * jitter));
};

/**
 * Status informado à API. O banco da API não tem "aguardando QR": grava `qr_required` como `connecting`
 * (apps/api/src/modules/whatsapp/instances/status-mapper.ts), e o assistente de conexão do web lê `connecting`
 * como "Celular encontrado. Conectando…" antes de qualquer leitura. Por isso, enquanto o aparelho não foi
 * pareado, informamos `disconnected` (os campos de QR continuam indo junto) e só usamos `connecting` depois do
 * pareamento: logo após a leitura do QR (restart 515) ou ao reconectar uma sessão existente.
 */
export const toApiStatus = (status: SessionStatus, paired: boolean): SessionStatus => {
  if (status === 'connected') return 'connected';
  if (status === 'connecting' && paired) return 'connecting';
  return 'disconnected';
};

type ConnectionView = {
  status: SessionStatus;
  connected: boolean;
  phoneNumber: string | null;
  jid: string | null;
  qr: string | null;
  qrExpiresAt: string | null;
  lastActivity: string | null;
  lastDisconnect: string | null;
  lastError: SessionErrorCode | null;
};

export type SessionView = ConnectionView & AccountSignals & { firstConnectedAt: string | null };

/** `boot`: reconexão automática ao subir o broker; `lazy`: GET status/QR ou create idempotente. */
export type StartTrigger = 'boot' | 'lazy';

/**
 * Uma sessão Baileys por instância. Máquina de estados:
 * disconnected → connecting → qr_required ⇄ (novo QR) → connecting (515) → connected → … → disconnected.
 * `generation` invalida eventos de sockets antigos (fechados por nós ou substituídos).
 */
export class WhatsAppSession {
  private sock: BrokerSocket | null = null;
  private auth: FileAuthState | null = null;
  private generation = 0;
  private starting: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private qrCount = 0;
  private pendingCredsSave: Promise<void> = Promise.resolve();
  /** Há um save de creds na fila que ainda não começou (para este estado de autenticação): novos pedidos pegam carona. */
  private credsSaveQueuedFor: FileAuthState | null = null;
  /** Cache das chaves Signal, ligado ao estado de autenticação atual (sobrevive a reconexões; some no reset). */
  private keyCache: { auth: FileAuthState; cache: SignalKeyCache } | null = null;
  private eventChain: Promise<void> = Promise.resolve();
  private readonly recentMessages = new Map<string, proto.IMessage>();
  private readonly log: Logger;
  private accountPollTimer: NodeJS.Timeout | null = null;
  private timelockFetch: Promise<void> | null = null;
  private capFetch: Promise<void> | null = null;
  private capFetchFailures = 0;
  private account: AccountState;
  /** Quedas 500 e 515 desde o último `open` (limitam reconexões/reinícios em sequência). */
  private badSessionStreak = 0;
  private restartsSinceOpen = 0;
  /** Logout/wipe em andamento: `start()` espera terminar (senão subiria com as credenciais sendo apagadas). */
  private resetting: Promise<void> | null = null;
  /** Instância apagada: nunca mais sobe socket. */
  private disposed = false;

  private state: ConnectionView = {
    status: 'disconnected',
    connected: false,
    phoneNumber: null,
    jid: null,
    qr: null,
    qrExpiresAt: null,
    lastActivity: null,
    lastDisconnect: null,
    lastError: null,
  };

  constructor(private readonly deps: SessionDeps) {
    this.log = deps.logger.child({ instanceId: deps.meta.id });
    // Último estado conhecido (meta.json): o restart não "esquece" restrição, cota nem banimento.
    this.account = { ...EMPTY_ACCOUNT_STATE, ...deps.meta.accountState };
    if (this.account.hardStop) this.state.lastError = this.account.hardStop;
  }

  get meta(): InstanceMeta {
    return this.deps.meta;
  }

  get id(): string {
    return this.deps.meta.id;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  view(): SessionView {
    return {
      ...this.state,
      ...pickAccountSignals(this.account),
      firstConnectedAt: this.deps.meta.firstConnectedAt ?? null,
    };
  }

  /**
   * A sessão pode subir sem pedido explícito? Depois de 402 (banimento temporário), só após `banEndsAt`.
   * Depois de 403/406 nunca no boot, e sob demanda no máximo a cada HARD_STOP_LAZY_RETRY_MS (o assistente do
   * web consulta o QR a cada 4 s: sem isso seriam ~15 logins por minuto numa conta banida).
   * Pareamento por código, logout e wipe não passam por aqui.
   */
  mayStart(trigger: StartTrigger): boolean {
    const hardStop = this.account.hardStop;
    if (!hardStop) return true;
    if (trigger === 'boot' && hardStop !== 'TEMPORARILY_BANNED') return false;
    const notBefore = this.account.retryNotBefore ? Date.parse(this.account.retryNotBefore) : NaN;
    return !Number.isFinite(notBefore) || this.now() >= notBefore;
  }

  /** Avisa o manager (que deduplica e manda WHATSAPP_INSTANCE_STATE). Nunca derruba a sessão. */
  private changed(): void {
    try {
      this.deps.hooks.onStateChange(this);
    } catch (error) {
      this.log.error({ error }, 'erro ao publicar o estado da instância');
    }
  }

  private persistMeta(): void {
    Promise.resolve()
      .then(() => this.deps.hooks.persistMeta(this))
      .catch((error: unknown) => this.log.error({ error }, 'falha ao salvar meta.json'));
  }

  /**
   * Atualiza (e persiste) o estado da conta. `notify: false` quando quem chama ainda vai mexer no status e
   * avisar no fim — evita publicar um estado intermediário (ex.: banido mas ainda "connected").
   */
  private updateAccount(patch: Partial<AccountState>, notify = true): void {
    const next: AccountState = { ...this.account, ...patch };
    if (sameAccountState(next, this.account)) return;
    this.account = next;
    this.deps.meta.accountState = { ...next };
    this.persistMeta();
    if (notify) this.changed();
  }

  private applyReachoutTimelock(lock: unknown): void {
    const patch = signalsFromTimelock(this.account, lock, this.now());
    if (!patch) return;
    if (patch.restrictionActive !== this.account.restrictionActive) {
      this.log.warn(
        { restrictionActive: patch.restrictionActive, endsAt: patch.restrictionEndsAt, type: patch.restrictionType },
        patch.restrictionActive
          ? 'WhatsApp restringiu novos contatos deste número (reachout timelock)'
          : 'restrição de novos contatos (reachout timelock) suspensa',
      );
    }
    this.updateAccount(patch);
  }

  private applyNewChatCap(info: unknown): void {
    const patch = signalsFromCapInfo(info);
    if (!patch) return;
    if (patch.newChatCapStatus && patch.newChatCapStatus !== this.account.newChatCapStatus && patch.newChatCapStatus !== 'NONE') {
      this.log.warn({ ...patch }, 'aviso de limite de conversas novas do WhatsApp');
    }
    this.updateAccount(patch);
  }

  private applyHardStop(hardStop: HardStop, details: FailureDetails): void {
    const now = this.now();
    const banEndsAt = hardStop === 'TEMPORARILY_BANNED' ? banEndsAtFrom(details.expire, now) : null;
    const retryNotBefore =
      hardStop === 'TEMPORARILY_BANNED'
        ? (banEndsAt ?? new Date(now + TEMP_BAN_FALLBACK_MS).toISOString())
        : new Date(now + HARD_STOP_LAZY_RETRY_MS).toISOString();
    this.log.error(
      { lastError: hardStop, banReasonCode: details.code, banEndsAt },
      hardStop === 'TEMPORARILY_BANNED'
        ? 'número banido temporariamente pelo WhatsApp (402): sem reconexão até o fim do banimento'
        : `número ${hardStop === 'LOCKED' ? 'bloqueado (403)' : 'banido (406)'} pelo WhatsApp: sem reconexão automática`,
    );
    this.updateAccount({ hardStop, banReasonCode: details.code, banEndsAt, retryNotBefore }, false);
  }

  /** Consulta a restrição de contato (coalescida: uma por vez). Falha/timeout só vai para o log. */
  private refreshReachoutTimelock(reason: string): Promise<void> {
    const sock = this.sock;
    if (!sock || typeof sock.fetchAccountReachoutTimelock !== 'function') return Promise.resolve();
    if (this.timelockFetch) return this.timelockFetch;
    const run = async () => {
      try {
        const lock = await withTimeout(() => sock.fetchAccountReachoutTimelock(), ACCOUNT_FETCH_TIMEOUT_MS, 'reachout timelock');
        // O próprio Baileys emite connection.update com o resultado; aplicar o retorno cobre eventos em buffer.
        if (this.sock === sock) this.applyReachoutTimelock(lock);
      } catch (error) {
        this.log.warn({ error, reason }, 'falha ao consultar a restrição de contato (reachout timelock)');
      }
    };
    const pending = run().finally(() => {
      this.timelockFetch = null;
    });
    this.timelockFetch = pending;
    return pending;
  }

  /** Consulta a cota de conversas novas (coalescida). Contas sem o recurso falham sempre: log baixo após a 1ª. */
  private refreshNewChatCap(reason: string): Promise<void> {
    const sock = this.sock;
    if (!sock || typeof sock.fetchNewChatMessageCap !== 'function') return Promise.resolve();
    if (this.capFetch) return this.capFetch;
    const run = async () => {
      try {
        const info = await withTimeout(() => sock.fetchNewChatMessageCap(), ACCOUNT_FETCH_TIMEOUT_MS, 'new chat message cap');
        this.capFetchFailures = 0;
        if (this.sock === sock) this.applyNewChatCap(info);
      } catch (error) {
        this.capFetchFailures += 1;
        const level = this.capFetchFailures === 1 ? 'warn' : 'debug';
        this.log[level]({ error, reason }, 'falha ao consultar a cota de conversas novas');
      }
    };
    const pending = run().finally(() => {
      this.capFetch = null;
    });
    this.capFetch = pending;
    return pending;
  }

  private startAccountPolling(sock: BrokerSocket): void {
    this.stopAccountPolling();
    this.accountPollTimer = setInterval(() => {
      if (this.sock !== sock || this.state.status !== 'connected') return;
      void this.refreshNewChatCap('poll');
      if (this.account.restrictionActive) void this.refreshReachoutTimelock('poll');
    }, ACCOUNT_POLL_INTERVAL_MS);
    this.accountPollTimer.unref?.();
  }

  private stopAccountPolling(): void {
    if (this.accountPollTimer) {
      clearInterval(this.accountPollTimer);
      this.accountPollTimer = null;
    }
  }

  get status(): SessionStatus {
    return this.state.status;
  }

  /** O aparelho já foi pareado (QR lido ou código concluído) e as credenciais estão carregadas. */
  get paired(): boolean {
    return isPaired(this.auth?.state.creds);
  }

  /** Há socket ativo ou sendo criado. */
  isRunning(): boolean {
    return this.sock !== null || this.starting !== null;
  }

  hasPairedCreds(): boolean {
    return isPaired(this.auth?.state.creds);
  }

  touch(): void {
    this.state.lastActivity = new Date(this.now()).toISOString();
  }

  /** Inicia o socket (idempotente: chamadas concorrentes esperam a mesma inicialização). */
  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.resetting) return this.resetting.then(() => this.start());
    if (this.sock) return Promise.resolve();
    if (this.starting) return this.starting;
    this.clearReconnectTimer();
    this.starting = this.openSocket().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async openSocket(): Promise<void> {
    const generation = ++this.generation;
    if (this.state.status !== 'qr_required') this.state.status = 'connecting';
    this.state.connected = false;
    if (this.state.lastError === 'START_FAILED') this.state.lastError = null;
    this.changed();

    try {
      if (!this.auth) {
        this.auth = await this.deps.loadAuthState(this.deps.authDir);
      }
      const version = await this.deps.resolveVersion();
      if (generation !== this.generation || !this.auth) return;

      const auth = this.auth;
      const keys = auth.state.keys;
      const guardedKeys = {
        get: keys.get.bind(keys),
        // Depois de um wipe, escritas atrasadas do socket antigo não podem gravar chaves (nem nas credenciais
        // novas, carregadas por outro start): só grava enquanto ESTE estado de autenticação for o atual.
        set: async (data: SignalDataSet) => {
          if (this.auth === auth) await keys.set(data);
        },
      };

      if (this.keyCache?.auth !== auth) {
        this.keyCache = { auth, cache: new SignalKeyCache(this.deps.now ? { now: this.deps.now } : {}) };
      }
      const sock = this.deps.createSocket({
        version,
        auth: {
          creds: auth.state.creds,
          keys: makeCacheableSignalKeyStore(guardedKeys, this.deps.baileysLogger, this.keyCache.cache),
        },
        browser: this.deps.browser,
        logger: this.deps.baileysLogger,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldIgnoreJid: (jid: string) => isIgnoredChat(jid),
        getMessage: async (key: WAMessageKey) => (key.id ? this.recentMessages.get(key.id) : undefined),
      });
      this.sock = sock;
      this.qrCount = 0;
      this.bind(sock, generation, auth);
    } catch (error) {
      if (generation === this.generation) {
        this.state.status = 'disconnected';
        this.state.lastDisconnect = `start failed: ${error instanceof Error ? error.message : String(error)}`;
        this.state.lastError = 'START_FAILED';
        this.changed();
      }
      this.log.error({ error }, 'falha ao iniciar a sessão do WhatsApp');
      throw error;
    }
  }

  private bind(sock: BrokerSocket, generation: number, auth: FileAuthState): void {
    const isCurrent = () => generation === this.generation && this.sock === sock;

    // O Baileys emite creds.update em rajadas (pre-keys, sync de app state, pushName…) e cada save grava o
    // creds.json inteiro com fsync. O save lê o objeto `creds` (mutado pelo Baileys) na hora em que roda: com um
    // save já na fila, os próximos updates pegam carona nele — no máximo um gravando e um esperando.
    sock.ev.on('creds.update', () => {
      if (this.auth !== auth || this.credsSaveQueuedFor === auth) return;
      this.credsSaveQueuedFor = auth;
      this.pendingCredsSave = this.pendingCredsSave
        .then(() => {
          if (this.credsSaveQueuedFor === auth) this.credsSaveQueuedFor = null;
          return this.auth === auth ? auth.saveCreds() : undefined;
        })
        .catch((error: unknown) => this.log.error({ error }, 'falha ao salvar credenciais'));
    });

    sock.ev.on('connection.update', (update) => {
      if (!isCurrent()) return;
      void this.onConnectionUpdate(sock, generation, update).catch((error: unknown) =>
        this.log.error({ error }, 'erro ao processar connection.update'),
      );
    });

    sock.ev.on('messages.upsert', (event) => {
      if (!isCurrent()) return;
      this.touch();
      this.serial(() => this.deps.hooks.onMessagesUpsert(this, event));
    });

    sock.ev.on('messages.update', (updates) => {
      if (!isCurrent()) return;
      this.serial(async () => {
        try {
          await this.deps.hooks.onMessagesUpdate(this, updates);
        } finally {
          // 463: conta restrita (ou contato sem tctoken). O rc14 deveria consultar a restrição aqui e não
          // consulta (o ramo do 463 vem antes do que chama fetchAccountReachoutTimelock): fazemos nós, depois
          // de enfileirar o ack, para o WHATSAPP_INSTANCE_STATE chegar à API depois dele. Nunca reenviamos.
          const failed = updates.filter((entry) => reachoutAckErrorOf(entry.update));
          if (failed.length > 0) {
            this.log.warn(
              { messageIds: failed.map((entry) => entry.key?.id), count: failed.length },
              'erro 463 no envio (conta possivelmente restrita para novos contatos); consultando a restrição',
            );
            void this.refreshReachoutTimelock('ack-463');
          }
        }
      });
    });

    sock.ev.on('message-capping.update', (info) => {
      if (!isCurrent()) return;
      this.applyNewChatCap(info);
    });

    // Só durante o vínculo (antes de conectar): detecta o pedido de passkey, que o Baileys não sabe atender.
    sock.ws.on('frame', (frame: unknown) => {
      if (!isCurrent() || this.state.status === 'connected' || this.state.lastError === 'PASSKEY_REQUIRED') return;
      if (frameMentionsPasskey(frame)) {
        this.state.lastError = 'PASSKEY_REQUIRED';
        this.changed();
        this.log.error(
          { tag: (frame as FrameNode).tag },
          'o WhatsApp pediu confirmação por passkey para vincular este número; o Baileys não suporta esse passo. ' +
            'O vínculo não vai concluir: remova a passkey da conta no celular (Configurações > Conta > Passkeys) e gere ' +
            'um novo QR, ou use outro número.',
        );
      }
    });
  }

  /** Processa eventos de mensagem em ordem (a resolução de LID é assíncrona). */
  private serial(task: () => Promise<void>): void {
    this.eventChain = this.eventChain
      .then(task)
      .catch((error: unknown) => this.log.error({ error }, 'erro ao encaminhar evento de mensagem'));
  }

  /** Aguarda os eventos de mensagem já recebidos serem enfileirados no webhook. */
  idle(): Promise<void> {
    return this.eventChain;
  }

  private async onConnectionUpdate(sock: BrokerSocket, generation: number, update: Partial<ConnectionState>) {
    const { connection, lastDisconnect, qr, reachoutTimeLock } = update;

    if (reachoutTimeLock) this.applyReachoutTimelock(reachoutTimeLock);

    if (qr) {
      this.qrCount += 1;
      const ttl = this.qrCount === 1 ? FIRST_QR_TTL_MS : NEXT_QR_TTL_MS;
      const expiresAt = new Date(this.now() + ttl).toISOString();
      const dataUrl = await this.deps.renderQr(qr);
      if (generation === this.generation && this.sock === sock && this.state.status !== 'connected') {
        this.state.qr = dataUrl;
        this.state.qrExpiresAt = expiresAt;
        this.state.status = 'qr_required';
        this.log.info({ qrCount: this.qrCount, expiresAt }, 'QR code disponível');
      }
    }

    if (connection === 'connecting' && !this.state.qr) {
      this.state.status = 'connecting';
    }

    if (connection === 'open') {
      const jid = sock.user?.id ? normalizeUserJid(sock.user.id) : null;
      this.state = {
        ...this.state,
        status: 'connected',
        connected: true,
        jid,
        phoneNumber: jid ? toDigits(jid) || null : null,
        qr: null,
        qrExpiresAt: null,
        lastDisconnect: null,
        lastError: null,
      };
      this.reconnectAttempts = 0;
      this.badSessionStreak = 0;
      this.restartsSinceOpen = 0;
      this.qrCount = 0;
      this.touch();
      this.log.info({ phoneNumber: this.state.phoneNumber }, 'WhatsApp conectado');
      this.onOpen(sock);
    }

    if (connection === 'close') {
      await this.onClose(lastDisconnect?.error);
    }

    this.changed();
  }

  private onOpen(sock: BrokerSocket): void {
    this.recordFirstConnection();
    // Conectou: a conta não está banida (o 402/403/406 acontece no login).
    this.updateAccount({ hardStop: null, retryNotBefore: null, banReasonCode: null, banEndsAt: null });
    this.startAccountPolling(sock);
    void this.refreshReachoutTimelock('connect');
    void this.refreshNewChatCap('connect');
  }

  /**
   * `firstConnectedAt` vai para a API como verdade (ela sempre aceita o valor informado), então só pode valer para
   * as credenciais atuais: guardamos junto a impressão digital delas (`firstConnectedCredsId`). Credenciais
   * diferentes das que conectaram primeiro — reset que não chegou ao disco, dados restaurados, novo vínculo —
   * são outro vínculo (talvez outro número): data e sinais da conta antigos são descartados.
   */
  private recordFirstConnection(): void {
    const meta = this.deps.meta;
    const credsId = credsFingerprint(this.auth?.state.creds);
    let changed = false;
    if (meta.firstConnectedAt && credsId && meta.firstConnectedCredsId && meta.firstConnectedCredsId !== credsId) {
      this.log.warn(
        { previousFirstConnectedAt: meta.firstConnectedAt },
        'credenciais diferentes das que conectaram primeiro: firstConnectedAt e sinais da conta recomeçam',
      );
      meta.firstConnectedAt = null;
      this.account = { ...EMPTY_ACCOUNT_STATE };
      meta.accountState = { ...EMPTY_ACCOUNT_STATE };
      changed = true;
    }
    if (!meta.firstConnectedAt) {
      meta.firstConnectedAt = new Date(this.now()).toISOString();
      meta.firstConnectedCredsId = credsId;
      changed = true;
    } else if (!meta.firstConnectedCredsId && credsId) {
      // meta.json anterior a este campo: adota as credenciais atuais.
      meta.firstConnectedCredsId = credsId;
      changed = true;
    }
    if (changed) this.persistMeta();
  }

  private async onClose(error: unknown): Promise<void> {
    const statusCode = statusCodeOf(error);
    // O socket fechado não volta: invalida eventos atrasados dele.
    this.generation += 1;
    this.sock = null;
    this.stopAccountPolling();
    this.state.connected = false;
    this.state.qr = null;
    this.state.qrExpiresAt = null;
    this.state.lastDisconnect = describeDisconnect(statusCode);
    const paired = this.hasPairedCreds();
    const hardStop = hardStopForStatus(statusCode);
    if (hardStop) {
      this.state.lastError = hardStop;
      this.applyHardStop(hardStop, failureDetailsOf(error));
    } else if (this.state.lastError !== 'PASSKEY_REQUIRED' || paired) {
      // O pedido de passkey é a causa real de um vínculo que caiu: não sobrescrever com o código genérico.
      this.state.lastError = errorCodeForClose(statusCode, paired);
    }

    let action = decideCloseAction(statusCode, paired);
    if (statusCode === DisconnectReason.badSession && action === 'reconnect') {
      this.badSessionStreak += 1;
      if (this.badSessionStreak >= MAX_BAD_SESSION_RETRIES) {
        // Credenciais mantidas: o operador decide (status/QR sob demanda tenta de novo; wipe/logout recomeça).
        this.log.error({ streak: this.badSessionStreak }, 'quedas 500 seguidas: reconexão automática suspensa');
        action = 'stop';
      }
    }
    this.log.info(
      { reason: this.state.lastDisconnect, action, lastError: this.state.lastError },
      'conexão com o WhatsApp encerrada',
    );

    switch (action) {
      case 'restart':
        this.restartsSinceOpen += 1;
        if (this.restartsSinceOpen > MAX_IMMEDIATE_RESTARTS) {
          this.scheduleReconnect();
          return;
        }
        this.state.status = 'connecting';
        await this.start().catch(() => this.scheduleReconnect());
        return;
      case 'reconnect':
        this.scheduleReconnect();
        return;
      case 'wipe':
        await this.exclusive(() => this.resetAuth());
        this.state.status = 'disconnected';
        return;
      case 'stop':
        this.state.status = 'disconnected';
        return;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectAttempts += 1;
    const delay = reconnectDelayMs(this.reconnectAttempts, this.deps.random);
    this.state.status = 'connecting';
    this.changed();
    this.log.warn({ attempt: this.reconnectAttempts, delayMs: delay }, 'reconectando ao WhatsApp');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start().catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Fecha o socket sem deslogar (o aparelho continua pareado). */
  private async closeSocket(): Promise<void> {
    this.generation += 1;
    this.clearReconnectTimer();
    this.stopAccountPolling();
    const starting = this.starting;
    if (starting) await starting.catch(() => undefined);
    const sock = this.sock;
    this.sock = null;
    if (sock) {
      await sock.end(undefined).catch((error: unknown) => this.log.debug({ error }, 'erro ao fechar socket'));
    }
    this.state.connected = false;
    this.state.qr = null;
    this.state.qrExpiresAt = null;
  }

  /**
   * Apaga as credenciais locais (o próximo start gera um QR novo). O próximo vínculo pode ser outro número:
   * zera firstConnectedAt e os sinais da conta (quem chama avisa a mudança de estado no fim).
   */
  private async resetAuth(): Promise<void> {
    // Sem `this.auth`, saves e escritas de chave atrasadas do socket antigo são descartados (ver bind/openSocket).
    this.auth = null;
    this.keyCache?.cache.flushAll();
    this.keyCache = null;
    await this.pendingCredsSave.catch(() => undefined);
    this.state.phoneNumber = null;
    this.state.jid = null;
    this.recentMessages.clear();
    this.account = { ...EMPTY_ACCOUNT_STATE };
    delete this.deps.meta.accountState;
    this.deps.meta.firstConnectedAt = null;
    this.deps.meta.firstConnectedCredsId = null;
    // meta.json zerado ANTES de apagar as credenciais: se o processo morrer no meio, o pior caso é uma sessão
    // pareada sem firstConnectedAt (a próxima conexão grava agora), nunca credenciais novas com a data antiga.
    await this.persistMetaNow();
    await this.deps.wipeAuthDir();
  }

  private async persistMetaNow(): Promise<void> {
    try {
      await this.deps.hooks.persistMeta(this);
    } catch (error) {
      this.log.error({ error }, 'falha ao salvar meta.json');
    }
  }

  /** Executa logout/wipe sem concorrência com `start()` (que espera) nem com outro reset. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.resetting ?? Promise.resolve();
    const run = previous.then(task);
    const done: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.resetting = done;
    // Registrado antes de qualquer `start()` em espera: quando ele continuar, `resetting` já foi limpo.
    void done.then(() => {
      if (this.resetting === done) this.resetting = null;
    });
    return run;
  }

  /** Instância apagada: fecha tudo e impede qualquer `start()` posterior (inclusive os que estavam esperando). */
  dispose(): void {
    this.disposed = true;
    this.clearReconnectTimer();
  }

  /** Desfaz `dispose()` quando a remoção falha (a instância continua registrada). */
  revive(): void {
    this.disposed = false;
  }

  /**
   * Logout pedido pela API. Conectado: avisa o WhatsApp (o aparelho some do celular) e apaga as credenciais.
   * Não conectado: encerra o que estiver rodando, descarta credenciais e devolve `false` (a API trata o 409
   * SESSION_NOT_CONNECTED como "já desconectado").
   */
  logout(): Promise<boolean> {
    return this.exclusive(() => this.doLogout());
  }

  private async doLogout(): Promise<boolean> {
    const sock = this.sock;
    const wasConnected = this.state.status === 'connected' && sock !== null;
    if (wasConnected && sock) {
      this.generation += 1; // o close disparado pelo logout não deve acionar reconexão nem wipe duplicado
      try {
        await sock.logout();
      } catch (error) {
        this.log.warn({ error }, 'logout no WhatsApp falhou; apagando credenciais locais mesmo assim');
      }
    }
    await this.closeSocket();
    await this.resetAuth();
    this.state.status = 'disconnected';
    this.state.lastDisconnect = wasConnected ? 'logout' : this.state.lastDisconnect;
    this.state.lastError = null;
    this.changed();
    return wasConnected;
  }

  /** Fecha o socket e apaga as credenciais (equivale a "esquecer" o aparelho localmente). */
  wipe(): Promise<void> {
    return this.exclusive(() => this.doWipe());
  }

  private async doWipe(): Promise<void> {
    await this.closeSocket();
    await this.resetAuth();
    this.state.status = 'disconnected';
    this.state.lastDisconnect = 'wiped';
    this.state.lastError = null;
    this.changed();
  }

  /** Desligamento do processo: fecha sem deslogar, para reconectar no próximo boot. */
  async shutdown(): Promise<void> {
    await this.closeSocket();
    await this.pendingCredsSave.catch(() => undefined);
  }

  async sendMessage(jid: string, content: AnyMessageContent): Promise<WAMessage> {
    const sock = this.sock;
    if (!sock || this.state.status !== 'connected') {
      throw new BrokerError(409, 'SESSION_NOT_CONNECTED', `A sessão da instância "${this.id}" não está conectada`);
    }
    let sent: WAMessage | undefined;
    try {
      sent = await sock.sendMessage(jid, content);
    } catch (error) {
      // Erro do Baileys no envio (conexão caiu no meio, mídia inacessível, falha de criptografia…): é falha do
      // upstream, não do broker. O detalhe fica no log (pode conter a URL assinada da mídia).
      this.log.warn({ error, jid }, 'o Baileys recusou o envio da mensagem');
      throw new BrokerError(502, 'SEND_FAILED', 'O WhatsApp recusou o envio da mensagem');
    }
    if (!sent?.key?.id) {
      throw new BrokerError(502, 'SEND_FAILED', 'O WhatsApp não confirmou o envio da mensagem');
    }
    if (sent.message) this.rememberMessage(sent.key.id, sent.message);
    this.touch();
    return sent;
  }

  private rememberMessage(id: string, message: proto.IMessage): void {
    this.recentMessages.delete(id);
    this.recentMessages.set(id, message);
    if (this.recentMessages.size > RECENT_MESSAGES_LIMIT) {
      const oldest = this.recentMessages.keys().next().value;
      if (oldest !== undefined) this.recentMessages.delete(oldest);
    }
  }

  /** Socket conectado (ou null), para consultas como onWhatsApp. */
  connectedSocket(): BrokerSocket | null {
    return this.state.status === 'connected' ? this.sock : null;
  }

  /** PN de um LID conhecido pela sessão (mapeamento mantido pelo Baileys 7). */
  async resolvePnForLid(lid: string): Promise<string | null> {
    try {
      return (await this.sock?.signalRepository?.lidMapping?.getPNForLID(lid)) ?? null;
    } catch (error) {
      this.log.debug({ error, lid }, 'falha ao resolver LID');
      return null;
    }
  }

  /**
   * Pareamento por código (alternativa ao QR): o socket precisa estar aberto e aguardando login.
   * Devolve o código de 8 caracteres a ser digitado no celular.
   */
  async requestPairingCode(phoneNumber: string, waitMs = 15_000): Promise<string> {
    if (this.state.status === 'connected') {
      throw new BrokerError(409, 'SESSION_ALREADY_CONNECTED', 'A instância já está conectada');
    }
    const digits = toDigits(phoneNumber);
    if (digits.length < 8 || digits.length > 15) {
      throw new BrokerError(400, 'INVALID_PHONE_NUMBER', 'phoneNumber inválido');
    }
    await this.start();
    const deadline = this.now() + waitMs;
    // O Baileys só aceita o pedido depois do handshake (quando emitiria o primeiro QR).
    while (this.state.status !== 'qr_required' && this.now() < deadline) {
      if (!this.sock) throw new BrokerError(503, 'SESSION_UNAVAILABLE', 'Não foi possível abrir a sessão do WhatsApp');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const sock = this.sock;
    if (!sock || this.state.status !== 'qr_required') {
      throw new BrokerError(503, 'SESSION_UNAVAILABLE', 'A sessão do WhatsApp não ficou pronta para parear');
    }
    return sock.requestPairingCode(digits);
  }
}

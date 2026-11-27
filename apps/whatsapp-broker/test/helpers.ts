import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initAuthCreds, type AuthenticationCreds, type UserFacingSocketConfig } from 'baileys';
import { pino } from 'pino';
import { vi } from 'vitest';

import type { BrokerConfig } from '../src/config.js';
import type { Downloader } from '../src/media/download.js';
import type { OutboundMediaFetcher } from '../src/media/outbound.js';
import type { FileAuthState } from '../src/instances/auth-state.js';
import { SessionManager } from '../src/instances/manager.js';
import type { BrokerSocket } from '../src/instances/session.js';
import type { WebhookEvent } from '../src/webhook/dispatcher.js';

export const silentLogger = pino({ level: 'silent' });

export const API_KEY = 'test-broker-key';

export const makeConfig = (overrides: Partial<BrokerConfig> = {}): BrokerConfig => ({
  nodeEnv: 'test',
  port: 0,
  host: '127.0.0.1',
  apiKey: API_KEY,
  dataDir: '/nonexistent',
  webhook: { defaultUrl: 'http://api.test/api/integrations/whatsapp/webhook', apiKey: 'webhook-key', hmacSecret: 'hmac-secret' },
  forwardGroups: false,
  forwardHistory: false,
  browserName: 'LeadEngine',
  logLevel: 'silent',
  baileysLogLevel: 'silent',
  waVersion: null,
  media: { allowHttp: true, allowedHosts: null },
  ...overrides,
});

/** Socket falso do Baileys: `ev`/`ws` são EventEmitters e os métodos são mocks. */
export class FakeSocket {
  readonly ev = new EventEmitter();
  readonly ws = new EventEmitter();
  user: { id: string } | undefined;
  private sent = 0;
  /** Resposta de fetchAccountReachoutTimelock (o padrão é "sem restrição", como o Baileys devolve). */
  reachoutTimelock: { isActive: boolean; timeEnforcementEnds?: Date; enforcementType?: string } = {
    isActive: false,
    enforcementType: 'DEFAULT',
  };
  /** Resposta de fetchNewChatMessageCap (o padrão é vazio: conta sem cota informada → nada muda). */
  newChatCap: Record<string, unknown> = {};

  readonly logout = vi.fn(async () => {
    this.emitClose(401);
  });
  readonly end = vi.fn(async (_error?: Error) => undefined);
  readonly sendMessage = vi.fn(async (jid: string, _content: unknown) => {
    this.sent += 1;
    return { key: { id: `WAMSG${this.sent}`, remoteJid: jid, fromMe: true }, message: { conversation: 'oi' } };
  });
  readonly onWhatsApp = vi.fn(async (...numbers: string[]) =>
    numbers.map((number) => ({ jid: `${number.replace(/\D/g, '')}@s.whatsapp.net`, exists: true })),
  );
  readonly requestPairingCode = vi.fn(async (_phone: string) => 'ABCD1234');
  readonly signalRepository = { lidMapping: { getPNForLID: vi.fn(async (_lid: string): Promise<string | null> => null) } };
  /** Como no rc14: emite connection.update { reachoutTimeLock } e devolve o mesmo objeto. */
  readonly fetchAccountReachoutTimelock = vi.fn(async () => {
    const result = { ...this.reachoutTimelock };
    this.emitConnection({ reachoutTimeLock: result });
    return result;
  });
  /** Como no rc14: só devolve o objeto do GraphQL (não emite message-capping.update). */
  readonly fetchNewChatMessageCap = vi.fn(async (): Promise<Record<string, unknown>> => ({ ...this.newChatCap }));

  constructor(readonly config: UserFacingSocketConfig) {}

  emitConnection(update: Record<string, unknown>): void {
    this.ev.emit('connection.update', update);
  }

  emitQr(qr = 'QR-PAYLOAD'): void {
    this.emitConnection({ qr });
  }

  open(jid = '5511988887777:3@s.whatsapp.net'): void {
    this.user = { id: jid };
    this.emitConnection({ connection: 'open' });
  }

  /** `data` imita o Boom do Baileys: no `<failure>` ele carrega `node.attrs` (ex.: { reason, code, expire }). */
  emitClose(statusCode?: number, data?: Record<string, unknown>): void {
    const error =
      statusCode === undefined
        ? undefined
        : Object.assign(new Error('closed'), { output: { statusCode }, ...(data ? { data } : {}) });
    this.emitConnection({ connection: 'close', lastDisconnect: { error, date: new Date() } });
  }

  asBrokerSocket(): BrokerSocket {
    return this as unknown as BrokerSocket;
  }
}

export type FakeAuth = FileAuthState & { saveCreds: ReturnType<typeof vi.fn> };

export const makeFakeAuth = (paired = false): FakeAuth => {
  const creds: AuthenticationCreds = initAuthCreds();
  if (paired) {
    creds.me = { id: '5511988887777:3@s.whatsapp.net', name: 'Loja' };
    creds.account = {};
  }
  const keys = new Map<string, unknown>();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => Object.fromEntries(ids.map((id) => [id, keys.get(`${type}-${id}`)]).filter(([, v]) => v)),
        set: async (data) => {
          for (const [type, entries] of Object.entries(data)) {
            for (const [id, value] of Object.entries(entries ?? {})) keys.set(`${type}-${id}`, value);
          }
        },
      },
    },
    saveCreds: vi.fn(async () => undefined),
  };
};

/** Flush de microtasks/timers pendentes sem avançar o relógio. */
export const tick = async (times = 5): Promise<void> => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

type Enqueued = { event: WebhookEvent; url: string | null };

export type ManagerHarness = {
  manager: SessionManager;
  sockets: FakeSocket[];
  /** Eventos de mensagem (UPSERT/UPDATE), na ordem. */
  events: Enqueued[];
  /** Só os WHATSAPP_INSTANCE_STATE, na ordem. */
  stateEvents: Enqueued[];
  /** Tudo o que foi enfileirado, na ordem (para checar a ordem entre ack e estado). */
  allEvents: Enqueued[];
  dataDir: string;
  lastSocket: () => FakeSocket;
  cleanup: () => Promise<void>;
};

export const makeManager = async (
  options: {
    config?: Partial<BrokerConfig>;
    pairedAuth?: boolean;
    downloader?: Downloader;
    /** Download de media.url no send-media (sem isto: o fetcher real, com a proteção contra SSRF). */
    fetchMedia?: OutboundMediaFetcher;
    /** Reaproveita o diretório (simula restart do broker); o cleanup apaga do mesmo jeito. */
    dataDir?: string;
    now?: () => number;
  } = {},
): Promise<ManagerHarness> => {
  const dataDir = options.dataDir ?? (await mkdtemp(path.join(tmpdir(), 'wa-broker-test-')));
  const sockets: FakeSocket[] = [];
  const events: Enqueued[] = [];
  const stateEvents: Enqueued[] = [];
  const allEvents: Enqueued[] = [];
  const manager = new SessionManager({
    config: makeConfig({ dataDir, ...options.config }),
    logger: silentLogger,
    webhook: {
      enqueue: (event, url) => {
        allEvents.push({ event, url });
        (event.event === 'WHATSAPP_INSTANCE_STATE' ? stateEvents : events).push({ event, url });
      },
    },
    createSocket: (config) => {
      const socket = new FakeSocket(config);
      sockets.push(socket);
      return socket.asBrokerSocket();
    },
    loadAuthState: async () => makeFakeAuth(options.pairedAuth ?? false),
    resolveVersion: async () => [2, 3000, 1],
    renderQr: async (qr) => `data:image/png;base64,${Buffer.from(qr).toString('base64')}`,
    ...(options.downloader ? { downloader: options.downloader } : {}),
    ...(options.fetchMedia ? { fetchMedia: options.fetchMedia } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  await manager.init();
  return {
    manager,
    sockets,
    events,
    stateEvents,
    allEvents,
    dataDir,
    lastSocket: () => {
      const socket = sockets.at(-1);
      if (!socket) throw new Error('nenhum socket criado');
      return socket;
    },
    cleanup: async () => {
      await manager.shutdown();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
};

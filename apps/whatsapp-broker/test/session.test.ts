import { DisconnectReason } from 'baileys';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderQrDataUrl } from '../src/instances/manager.js';
import {
  decideCloseAction,
  MAX_BAD_SESSION_RETRIES,
  errorCodeForClose,
  frameMentionsPasskey,
  reconnectDelayMs,
  toApiStatus,
  WhatsAppSession,
  type SessionDeps,
} from '../src/instances/session.js';

describe('toApiStatus', () => {
  it('só informa "connecting" depois do pareamento; aguardando QR vira "disconnected"', () => {
    expect(toApiStatus('connected', true)).toBe('connected');
    expect(toApiStatus('connecting', true)).toBe('connecting');
    expect(toApiStatus('connecting', false)).toBe('disconnected');
    expect(toApiStatus('qr_required', false)).toBe('disconnected');
    expect(toApiStatus('disconnected', true)).toBe('disconnected');
  });
});
import { FakeSocket, makeFakeAuth, silentLogger, tick, type FakeAuth } from './helpers.js';

const makeSession = (options: { paired?: boolean; now?: () => number } = {}) => {
  const sockets: FakeSocket[] = [];
  let auth: FakeAuth = makeFakeAuth(options.paired ?? false);
  const loadAuthState = vi.fn(async () => auth);
  const wipeAuthDir = vi.fn(async () => {
    auth = makeFakeAuth(false);
  });
  const hooks = {
    onMessagesUpsert: vi.fn(async () => undefined),
    onMessagesUpdate: vi.fn(async () => undefined),
    onStateChange: vi.fn((_session: WhatsAppSession) => undefined),
    persistMeta: vi.fn(async (_session: WhatsAppSession) => undefined),
  };
  const deps: SessionDeps = {
    meta: { id: 'inst', name: 'Inst', tenantId: 't1', webhookUrl: null, createdAt: '2026-01-01T00:00:00.000Z' },
    authDir: '/tmp/never-used',
    logger: silentLogger,
    baileysLogger: silentLogger,
    browser: ['LeadEngine', 'Chrome', '1.0.0'],
    createSocket: (config) => {
      const socket = new FakeSocket(config);
      sockets.push(socket);
      return socket.asBrokerSocket();
    },
    loadAuthState,
    wipeAuthDir,
    resolveVersion: async () => [2, 3000, 1],
    renderQr: async (qr) => `data:image/png;base64,${Buffer.from(qr).toString('base64')}`,
    hooks,
    random: () => 0.5, // jitter neutro (fator 1.0)
    ...(options.now ? { now: options.now } : {}),
  };
  const session = new WhatsAppSession(deps);
  return { session, sockets, wipeAuthDir, loadAuthState, hooks, last: () => sockets.at(-1)! };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('decideCloseAction', () => {
  it.each([
    [DisconnectReason.restartRequired, false, 'restart'],
    [DisconnectReason.restartRequired, true, 'restart'],
    [DisconnectReason.loggedOut, true, 'wipe'],
    [DisconnectReason.badSession, true, 'reconnect'],
    [DisconnectReason.badSession, false, 'stop'],
    [DisconnectReason.multideviceMismatch, true, 'wipe'],
    [DisconnectReason.connectionReplaced, true, 'stop'],
    [402, true, 'stop'],
    [DisconnectReason.forbidden, true, 'stop'],
    [406, true, 'stop'],
    [DisconnectReason.timedOut, false, 'stop'],
    [DisconnectReason.timedOut, true, 'reconnect'],
    [DisconnectReason.connectionClosed, true, 'reconnect'],
    [DisconnectReason.connectionClosed, false, 'stop'],
    [DisconnectReason.unavailableService, true, 'reconnect'],
    [undefined, true, 'reconnect'],
  ] as const)('código %s (pareado=%s) → %s', (code, paired, expected) => {
    expect(decideCloseAction(code, paired)).toBe(expected);
  });

  it('códigos acionáveis em lastError', () => {
    expect(errorCodeForClose(DisconnectReason.timedOut, false)).toBe('QR_EXPIRED');
    expect(errorCodeForClose(DisconnectReason.timedOut, true)).toBeNull();
    expect(errorCodeForClose(DisconnectReason.loggedOut, true)).toBe('LOGGED_OUT');
    expect(errorCodeForClose(DisconnectReason.connectionReplaced, true)).toBe('CONNECTION_REPLACED');
    expect(errorCodeForClose(402, true)).toBe('TEMPORARILY_BANNED');
    expect(errorCodeForClose(DisconnectReason.forbidden, true)).toBe('LOCKED');
    expect(errorCodeForClose(406, false)).toBe('BANNED');
  });
});

describe('reconnectDelayMs', () => {
  it('dobra a partir de 1s até o teto de 30s', () => {
    const neutral = () => 0.5;
    expect([1, 2, 3, 4, 5, 6, 7].map((attempt) => reconnectDelayMs(attempt, neutral))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
    expect(reconnectDelayMs(1, () => 0)).toBe(800);
    expect(reconnectDelayMs(10, () => 1)).toBe(30_000);
  });
});

describe('WhatsAppSession', () => {
  it('configura o socket: navegador, sem histórico completo, sem online automático', async () => {
    const { session, last } = makeSession();
    await session.start();
    const config = last().config;
    expect(config.browser).toEqual(['LeadEngine', 'Chrome', '1.0.0']);
    expect(config.syncFullHistory).toBe(false);
    expect(config.markOnlineOnConnect).toBe(false);
    expect(config.version).toEqual([2, 3000, 1]);
    expect(config.shouldIgnoreJid?.('status@broadcast')).toBe(true);
    expect(config.shouldIgnoreJid?.('5511988887777@s.whatsapp.net')).toBe(false);
  });

  it('starts concorrentes criam um único socket', async () => {
    const { session, sockets } = makeSession();
    await Promise.all([session.start(), session.start(), session.start()]);
    expect(sockets).toHaveLength(1);
  });

  it('QR: primeiro vale 60s, os seguintes 20s; conectado limpa o QR', async () => {
    let now = Date.parse('2026-11-25T12:00:00.000Z');
    const { session, last } = makeSession({ now: () => now });
    await session.start();
    expect(session.view().status).toBe('connecting');

    last().emitQr('ref-1');
    await tick();
    expect(session.view()).toMatchObject({ status: 'qr_required', qrExpiresAt: '2026-11-25T12:01:00.000Z' });
    expect(session.view().qr).toMatch(/^data:image\/png;base64,/);

    now += 60_000;
    last().emitQr('ref-2');
    await tick();
    expect(session.view().qrExpiresAt).toBe('2026-11-25T12:01:20.000Z');

    last().open('5511988887777:7@s.whatsapp.net');
    await tick();
    expect(session.view()).toMatchObject({
      status: 'connected',
      connected: true,
      qr: null,
      qrExpiresAt: null,
      jid: '5511988887777@s.whatsapp.net',
      phoneNumber: '5511988887777',
    });
  });

  it('515 depois do scan: reinicia na hora com as mesmas credenciais', async () => {
    const { session, sockets, loadAuthState } = makeSession();
    await session.start();
    sockets[0]!.emitQr();
    await tick();
    sockets[0]!.emitClose(DisconnectReason.restartRequired);
    await tick();
    expect(sockets).toHaveLength(2);
    expect(loadAuthState).toHaveBeenCalledTimes(1);
    sockets[1]!.open();
    await tick();
    expect(session.view().status).toBe('connected');
  });

  it('401 (aparelho removido no celular): apaga credenciais e não reconecta', async () => {
    vi.useFakeTimers();
    const { session, sockets, wipeAuthDir } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.emitClose(DisconnectReason.loggedOut);
    await vi.advanceTimersByTimeAsync(0);
    expect(wipeAuthDir).toHaveBeenCalledTimes(1);
    expect(session.view()).toMatchObject({ status: 'disconnected', phoneNumber: null, lastError: 'LOGGED_OUT' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(1);
  });

  it('500 (badSession, transitório no Baileys): NÃO apaga credenciais; reconecta e para após quedas seguidas', async () => {
    vi.useFakeTimers();
    const { session, sockets, wipeAuthDir } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(0);

    // Uma queda 500 isolada: reconecta com backoff e o contador zera ao conectar.
    sockets[0]!.emitClose(DisconnectReason.badSession);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    await vi.advanceTimersByTimeAsync(0);

    // Quedas 500 seguidas sem conectar: para em BAD_SESSION, credenciais mantidas.
    for (let index = 0; index < MAX_BAD_SESSION_RETRIES; index += 1) {
      sockets.at(-1)!.emitClose(DisconnectReason.badSession);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(sockets).toHaveLength(1 + MAX_BAD_SESSION_RETRIES);
    expect(session.view()).toMatchObject({ status: 'disconnected', lastError: 'BAD_SESSION' });
    expect(session.isRunning()).toBe(false);
    expect(wipeAuthDir).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sockets).toHaveLength(1 + MAX_BAD_SESSION_RETRIES);
  });

  it('515 repetido sem conectar: os primeiros reiniciam na hora, depois com backoff (sem loop apertado)', async () => {
    vi.useFakeTimers();
    const { session, sockets } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.emitClose(DisconnectReason.restartRequired);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitClose(DisconnectReason.restartRequired);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(3);
    sockets[2]!.emitClose(DisconnectReason.restartRequired);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(3); // terceiro 515 seguido: espera o backoff
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(4);
    sockets[3]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.view().status).toBe('connected');
  });

  it('start durante logout/wipe espera o reset: nunca sobe com as credenciais que estão sendo apagadas', async () => {
    const { session, sockets, wipeAuthDir, loadAuthState } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    await tick();
    const oldAuth = (await loadAuthState.mock.results[0]!.value) as FakeAuth;

    let releaseWipe: () => void = () => undefined;
    wipeAuthDir.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseWipe = resolve;
        }),
    );
    const logout = session.logout();
    await tick();
    const restarted = session.start(); // ex.: o web consultando o QR durante o logout
    await tick();
    expect(sockets).toHaveLength(1);

    releaseWipe();
    expect(await logout).toBe(true);
    await restarted;
    expect(sockets).toHaveLength(2);
    // Recarregou do disco (já sem as credenciais antigas) em vez de reaproveitar as da memória.
    expect(loadAuthState).toHaveBeenCalledTimes(2);
    expect(loadAuthState.mock.invocationCallOrder[1]).toBeGreaterThan(wipeAuthDir.mock.invocationCallOrder[0]!);
    expect(oldAuth.saveCreds).not.toHaveBeenCalled();
  });

  it('creds.update e escritas de chave do socket antigo não tocam as credenciais novas', async () => {
    let auths: FakeAuth[] = [];
    const { session, sockets, loadAuthState } = makeSession({ paired: true });
    loadAuthState.mockImplementation(async () => {
      const auth = makeFakeAuth(false);
      auth.state.keys.set = vi.fn(async () => undefined);
      auths = [...auths, auth];
      return auth;
    });
    await session.start();
    const old = sockets[0]!;
    old.open();
    await tick();
    await session.wipe();
    await session.start();
    expect(auths).toHaveLength(2);

    old.ev.emit('creds.update', {});
    await old.config.auth.keys.set({ 'pre-key': { 1: null } });
    await tick();
    expect(auths[0]!.saveCreds).not.toHaveBeenCalled();
    expect(auths[1]!.saveCreds).not.toHaveBeenCalled();
    expect(auths[0]!.state.keys.set).not.toHaveBeenCalled();
    expect(auths[1]!.state.keys.set).not.toHaveBeenCalled();
  });

  it('logout/wipe zeram o meta.json ANTES de apagar as credenciais', async () => {
    const { session, sockets, wipeAuthDir, hooks } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    await tick();
    const order: string[] = [];
    hooks.persistMeta.mockImplementation(async (current: WhatsAppSession) => {
      order.push(`meta:${current.meta.firstConnectedAt}`);
    });
    wipeAuthDir.mockImplementationOnce(async () => {
      order.push('wipe');
    });
    await session.wipe();
    expect(order).toEqual(['meta:null', 'wipe']);
  });

  it('firstConnectedAt é das credenciais: credenciais diferentes no open recomeçam a data e os sinais', async () => {
    let now = Date.parse('2026-11-25T12:00:00.000Z');
    const { session, sockets, loadAuthState } = makeSession({ paired: true, now: () => now });
    await session.start();
    sockets[0]!.open();
    await tick();
    const first = session.view().firstConnectedAt;
    expect(first).toBe('2026-11-25T12:00:00.000Z');
    expect(session.meta.firstConnectedCredsId).toMatch(/^[a-f0-9]{32}$/);

    // Reconexão com as mesmas credenciais: mantém.
    now += 3_600_000;
    sockets[0]!.emitClose(DisconnectReason.connectionClosed);
    await tick();
    await session.start();
    sockets[1]!.open();
    await tick();
    expect(session.view().firstConnectedAt).toBe(first);

    // meta.json antigo sobreviveu a um reset que não chegou ao disco: credenciais novas no open → data nova.
    session.meta.accountState = { ...session.meta.accountState!, restrictionActive: true };
    await session.shutdown();
    loadAuthState.mockImplementation(async () => makeFakeAuth(true));
    session['auth'] = null;
    now += 3_600_000;
    await session.start();
    sockets.at(-1)!.open();
    await tick();
    expect(session.view().firstConnectedAt).toBe('2026-11-25T14:00:00.000Z');
    expect(session.view().restrictionActive).toBe(false);
  });

  it('440 (conexão substituída): desconecta sem apagar nem reconectar', async () => {
    vi.useFakeTimers();
    const { session, sockets, wipeAuthDir } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    sockets[0]!.emitClose(DisconnectReason.connectionReplaced);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wipeAuthDir).not.toHaveBeenCalled();
    expect(session.view()).toMatchObject({ status: 'disconnected', lastError: 'CONNECTION_REPLACED' });
    expect(sockets).toHaveLength(1);
  });

  it('408 sem pareamento (QRs esgotados): para; com pareamento: reconecta com backoff', async () => {
    const unpaired = makeSession();
    await unpaired.session.start();
    unpaired.last().emitClose(DisconnectReason.timedOut);
    await tick();
    expect(unpaired.session.view().status).toBe('disconnected');
    expect(unpaired.session.isRunning()).toBe(false);

    vi.useFakeTimers();
    const paired = makeSession({ paired: true });
    await paired.session.start();
    paired.last().open();
    paired.last().emitClose(DisconnectReason.connectionLost);
    await vi.advanceTimersByTimeAsync(0);
    expect(paired.session.view().status).toBe('connecting');
    expect(paired.sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(paired.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(paired.sockets).toHaveLength(2); // 1s

    paired.last().emitClose(DisconnectReason.connectionClosed);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(paired.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(paired.sockets).toHaveLength(3); // 2s

    paired.last().open();
    await vi.advanceTimersByTimeAsync(0);
    paired.last().emitClose(DisconnectReason.connectionClosed);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(paired.sockets).toHaveLength(4); // contador zerou ao conectar
  });

  it('logout conectado: chama sock.logout, apaga credenciais e ignora o close do próprio logout', async () => {
    const { session, sockets, wipeAuthDir } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    await tick();
    expect(await session.logout()).toBe(true);
    await tick();
    expect(sockets[0]!.logout).toHaveBeenCalledTimes(1);
    expect(wipeAuthDir).toHaveBeenCalledTimes(1);
    expect(session.view()).toMatchObject({ status: 'disconnected', connected: false, phoneNumber: null });
    expect(sockets).toHaveLength(1);
  });

  it('logout sem conexão: encerra o QR em andamento e devolve false', async () => {
    const { session, sockets } = makeSession();
    await session.start();
    sockets[0]!.emitQr();
    await tick();
    expect(await session.logout()).toBe(false);
    expect(sockets[0]!.end).toHaveBeenCalled();
    expect(session.view()).toMatchObject({ status: 'disconnected', qr: null });
  });

  it('shutdown fecha sem deslogar', async () => {
    const { session, sockets, wipeAuthDir } = makeSession({ paired: true });
    await session.start();
    sockets[0]!.open();
    await session.shutdown();
    expect(sockets[0]!.end).toHaveBeenCalledWith(undefined);
    expect(sockets[0]!.logout).not.toHaveBeenCalled();
    expect(wipeAuthDir).not.toHaveBeenCalled();
  });

  it('eventos de um socket antigo são ignorados', async () => {
    const { session, sockets } = makeSession({ paired: true });
    await session.start();
    const old = sockets[0]!;
    old.emitClose(DisconnectReason.restartRequired);
    await tick();
    old.open();
    await tick();
    expect(session.view().status).toBe('connecting');
  });

  it('salva credenciais a cada creds.update e encaminha mensagens em ordem', async () => {
    const { session, sockets, hooks, loadAuthState } = makeSession();
    await session.start();
    const auth = (await loadAuthState.mock.results[0]!.value) as FakeAuth;
    sockets[0]!.ev.emit('creds.update', {});
    sockets[0]!.ev.emit('messages.upsert', { messages: [], type: 'notify' });
    sockets[0]!.ev.emit('messages.update', []);
    await session.idle();
    await tick();
    expect(auth.saveCreds).toHaveBeenCalledTimes(1);
    expect(hooks.onMessagesUpsert).toHaveBeenCalledTimes(1);
    expect(hooks.onMessagesUpdate).toHaveBeenCalledTimes(1);
  });

  it('rajada de creds.update vira no máximo um save gravando e um na fila (sempre com o estado mais novo)', async () => {
    const { session, sockets, loadAuthState } = makeSession();
    await session.start();
    const auth = (await loadAuthState.mock.results[0]!.value) as FakeAuth;
    let release: () => void = () => undefined;
    const snapshots: unknown[] = [];
    auth.saveCreds.mockImplementation(async () => {
      snapshots.push(auth.state.creds.nextPreKeyId);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    // Antes: 50 updates = 50 gravações do creds.json (cada uma com fsync).
    for (let index = 1; index <= 50; index += 1) {
      auth.state.creds.nextPreKeyId = index; // o Baileys faz Object.assign(creds, update) antes dos nossos listeners
      sockets[0]!.ev.emit('creds.update', { nextPreKeyId: index });
    }
    await tick();
    expect(auth.saveCreds).toHaveBeenCalledTimes(1);
    expect(snapshots).toEqual([50]);

    // Update durante a gravação: um (só um) save novo na fila, que grava o valor mais recente.
    for (let index = 51; index <= 60; index += 1) {
      auth.state.creds.nextPreKeyId = index;
      sockets[0]!.ev.emit('creds.update', { nextPreKeyId: index });
    }
    release();
    await tick();
    expect(auth.saveCreds).toHaveBeenCalledTimes(2);
    expect(snapshots).toEqual([50, 60]);
    release();
    await tick();
    expect(auth.saveCreds).toHaveBeenCalledTimes(2);
  });

  it('cache de chaves Signal é do estado de autenticação: sobrevive à reconexão e some no wipe', async () => {
    const { session, sockets, loadAuthState } = makeSession({ paired: true });
    await session.start();
    const auth = (await loadAuthState.mock.results[0]!.value) as FakeAuth;
    const storeGet = vi.spyOn(auth.state.keys, 'get');
    sockets[0]!.open();
    await tick();
    await sockets[0]!.config.auth.keys.set({ session: { 'a.0': Buffer.from('s') } });

    // Queda + reconexão: socket novo, mesmo cache (antes: um NodeCache novo por socket, com setInterval nunca limpo).
    vi.useFakeTimers();
    sockets[0]!.emitClose(DisconnectReason.connectionClosed);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await tick();
    expect(sockets).toHaveLength(2);
    const cached = await sockets[1]!.config.auth.keys.get('session', ['a.0']);
    expect(Buffer.from(cached['a.0']!)).toEqual(Buffer.from('s'));
    expect(storeGet).not.toHaveBeenCalled();

    await session.wipe();
    await session.start();
    const fresh = await sockets[2]!.config.auth.keys.get('session', ['a.0']);
    expect(fresh['a.0']).toBeUndefined();
  });

  it('pedido de passkey no vínculo vira lastError=PASSKEY_REQUIRED e sobrevive ao close', async () => {
    const { session, sockets } = makeSession();
    await session.start();
    sockets[0]!.emitQr();
    await tick();
    sockets[0]!.ws.emit('frame', { tag: 'iq', attrs: { type: 'set' }, content: [{ tag: 'passkey_prologue_request', attrs: {} }] });
    expect(session.view().lastError).toBe('PASSKEY_REQUIRED');
    sockets[0]!.emitClose(DisconnectReason.timedOut);
    await tick();
    expect(session.view()).toMatchObject({ status: 'disconnected', lastError: 'PASSKEY_REQUIRED' });
  });
});

describe('frameMentionsPasskey', () => {
  it('detecta tag ou atributo com passkey e ignora frames comuns', () => {
    expect(frameMentionsPasskey({ tag: 'passkey_prologue_request', attrs: {} })).toBe(true);
    expect(frameMentionsPasskey({ tag: 'iq', attrs: { xmlns: 'md' }, content: [{ tag: 'pair-device', attrs: { reason: 'passkey' } }] })).toBe(true);
    expect(frameMentionsPasskey({ tag: 'iq', attrs: { xmlns: 'md' }, content: [{ tag: 'pair-device', attrs: {} }] })).toBe(false);
    expect(frameMentionsPasskey(Buffer.from('passkey'))).toBe(false);
    expect(frameMentionsPasskey(null)).toBe(false);
  });
});

describe('renderQrDataUrl', () => {
  it('gera um PNG em data URL', async () => {
    const dataUrl = await renderQrDataUrl('2@abc,def,ghi');
    expect(dataUrl).toMatch(/^data:image\/png;base64,/);
    const png = Buffer.from(dataUrl.split(',')[1]!, 'base64');
    expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
  });
});

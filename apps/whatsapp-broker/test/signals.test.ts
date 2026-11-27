import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  banEndsAtFrom,
  failureDetailsOf,
  reachoutAckErrorOf,
  signalsFromCapInfo,
  signalsFromTimelock,
  withTimeout,
} from '../src/instances/account-signals.js';
import { InstanceRegistry } from '../src/instances/registry.js';
import { ACCOUNT_POLL_INTERVAL_MS, WhatsAppSession, type SessionDeps, type SessionView } from '../src/instances/session.js';
import { FakeSocket, makeFakeAuth, makeManager, silentLogger, tick, type ManagerHarness } from './helpers.js';

const T0 = Date.parse('2026-11-25T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const NO_SIGNALS = {
  restrictionActive: false,
  restrictionEndsAt: null,
  restrictionType: null,
  newChatCapStatus: null,
  newChatQuotaTotal: null,
  newChatQuotaUsed: null,
  newChatCycleEndsAt: null,
  banReasonCode: null,
  banEndsAt: null,
};

/** Ack de erro 463 exatamente como o rc14 emite (messages-recv.js, handleBadAck). */
const ack463 = (id: string) => ({
  key: { remoteJid: '5511977776666@s.whatsapp.net', fromMe: true, id },
  update: { status: 0, messageStubParameters: ['463', 'Your account has been restricted'] },
});

afterEach(() => {
  vi.useRealTimers();
});

const writePairedCreds = async (dataDir: string, id: string) => {
  const authDir = new InstanceRegistry(dataDir).authDirFor(id);
  await mkdir(authDir, { recursive: true });
  await writeFile(path.join(authDir, 'creds.json'), JSON.stringify({ registered: true }));
};

describe('account-signals (funções puras)', () => {
  it('reachoutTimeLock: ativa com data, ativa sem expiração (agora+60s, estável) e suspensa', () => {
    const ends = new Date('2026-11-26T08:00:00.000Z');
    expect(signalsFromTimelock(NO_SIGNALS, { isActive: true, timeEnforcementEnds: ends, enforcementType: 'BIZ_QUALITY' }, T0)).toEqual({
      restrictionActive: true,
      restrictionEndsAt: '2026-11-26T08:00:00.000Z',
      restrictionType: 'BIZ_QUALITY',
    });

    const first = signalsFromTimelock(NO_SIGNALS, { isActive: true, enforcementType: 'DEFAULT' }, T0)!;
    expect(first.restrictionEndsAt).toBe(iso(T0 + 60_000));
    // O fetch emite o evento e devolve o mesmo objeto: a segunda aplicação não pode gerar outro "agora+60s".
    const again = signalsFromTimelock({ ...NO_SIGNALS, ...first }, { isActive: true, enforcementType: 'DEFAULT' }, T0 + 5_000)!;
    expect(again.restrictionEndsAt).toBe(iso(T0 + 60_000));
    // Estimativa vencida: nova estimativa.
    const expired = signalsFromTimelock({ ...NO_SIGNALS, ...first }, { isActive: true }, T0 + 120_000)!;
    expect(expired).toEqual({ restrictionActive: true, restrictionEndsAt: iso(T0 + 180_000), restrictionType: null });

    expect(signalsFromTimelock({ ...NO_SIGNALS, ...first }, { isActive: false, enforcementType: 'DEFAULT' }, T0)).toEqual({
      restrictionActive: false,
      restrictionEndsAt: null,
      restrictionType: null,
    });
    expect(signalsFromTimelock(NO_SIGNALS, null, T0)).toBeNull();
  });

  it('cota de conversas novas: números em texto, epoch em segundos, status desconhecido e payload parcial', () => {
    expect(
      signalsFromCapInfo({
        total_quota: '250',
        used_quota: 17,
        cycle_start_timestamp: '1764028800',
        cycle_end_timestamp: '1764633600',
        capping_status: 'second_warning',
        mv_status: 'NOT_ACTIVE',
      }),
    ).toEqual({
      newChatQuotaTotal: 250,
      newChatQuotaUsed: 17,
      newChatCycleEndsAt: '2025-12-02T00:00:00.000Z',
      newChatCapStatus: 'SECOND_WARNING',
    });
    expect(signalsFromCapInfo({ used_quota: 3 })).toEqual({ newChatQuotaUsed: 3 });
    expect(signalsFromCapInfo({ capping_status: 'WHATEVER' })).toEqual({ newChatCapStatus: null });
    expect(signalsFromCapInfo({})).toBeNull();
    expect(signalsFromCapInfo('x')).toBeNull();
  });

  it('nó <failure> do 402: code/expire em error.data (Boom) ou data.attrs', () => {
    expect(failureDetailsOf({ data: { reason: '402', code: '101', expire: '86400' } })).toEqual({ code: 101, expire: 86_400 });
    expect(failureDetailsOf({ data: { attrs: { code: '104', expire: '3600' } } })).toEqual({ code: 104, expire: 3_600 });
    expect(failureDetailsOf({ data: { reason: '403' } })).toEqual({ code: null, expire: null });
    expect(failureDetailsOf(new Error('x'))).toEqual({ code: null, expire: null });
    expect(banEndsAtFrom(3_600, T0)).toBe(iso(T0 + 3_600_000));
    expect(banEndsAtFrom(1_764_633_600, T0)).toBe('2025-12-02T00:00:00.000Z'); // epoch absoluto
    expect(banEndsAtFrom(null, T0)).toBeNull();
  });

  it('erro 463 no ack', () => {
    expect(reachoutAckErrorOf(ack463('X').update)).toEqual({ error: '463', errorText: 'Your account has been restricted' });
    expect(reachoutAckErrorOf({ status: 0, messageStubParameters: ['463'] })).toEqual({
      error: '463',
      errorText: 'Your account has been restricted',
    });
    expect(reachoutAckErrorOf({ status: 0, messageStubParameters: ['479'] })).toBeNull();
    expect(reachoutAckErrorOf({ status: 3 })).toBeNull();
  });

  it('withTimeout rejeita no prazo e converte erro síncrono em rejeição', async () => {
    vi.useFakeTimers();
    const pending = withTimeout(() => new Promise<never>(() => undefined), 15_000, 'teste');
    const assertion = expect(pending).rejects.toThrow('teste: sem resposta em 15000 ms');
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    await expect(
      withTimeout(() => {
        throw new Error('síncrono');
      }, 1_000, 'x'),
    ).rejects.toThrow('síncrono');
    expect(vi.getTimerCount()).toBe(0);
  });
});

const makeSession = (options: { paired?: boolean; accountState?: SessionDeps['meta']['accountState'] } = {}) => {
  const sockets: FakeSocket[] = [];
  /** O que a sessão publicou, capturado no momento da publicação. */
  const published: SessionView[] = [];
  const hooks = {
    onMessagesUpsert: vi.fn(async () => undefined),
    onMessagesUpdate: vi.fn(async () => undefined),
    onStateChange: vi.fn((session: WhatsAppSession) => {
      published.push(session.view());
    }),
    persistMeta: vi.fn(async (_session: WhatsAppSession) => undefined),
  };
  const deps: SessionDeps = {
    meta: {
      id: 'inst',
      name: 'Inst',
      tenantId: 't1',
      webhookUrl: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...(options.accountState ? { accountState: options.accountState } : {}),
    },
    authDir: '/tmp/never-used',
    logger: silentLogger,
    baileysLogger: silentLogger,
    browser: ['LeadEngine', 'Chrome', '1.0.0'],
    createSocket: (config) => {
      const socket = new FakeSocket(config);
      sockets.push(socket);
      return socket.asBrokerSocket();
    },
    loadAuthState: async () => makeFakeAuth(options.paired ?? true),
    wipeAuthDir: async () => undefined,
    resolveVersion: async () => [2, 3000, 1],
    renderQr: async (qr) => `data:image/png;base64,${Buffer.from(qr).toString('base64')}`,
    hooks,
    random: () => 0.5,
  };
  const session = new WhatsAppSession(deps);
  return { session, sockets, hooks, published, meta: deps.meta, last: () => sockets.at(-1)! };
};

describe('WhatsAppSession: sinais da conta com relógio falso', () => {
  it('consulta cota e restrição ao conectar, a cota a cada 30 min, e para tudo no close', async () => {
    vi.useFakeTimers({ now: T0 });
    const { session, last } = makeSession();
    await session.start();
    // Timers que não são nossos (ex.: o NodeCache do makeCacheableSignalKeyStore do Baileys).
    const baseline = vi.getTimerCount();
    const socket = last();
    socket.newChatCap = { total_quota: 100, used_quota: 10, capping_status: 'NONE', cycle_end_timestamp: '1764633600' };
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1);
    expect(socket.fetchNewChatMessageCap).toHaveBeenCalledTimes(1);
    expect(session.view()).toMatchObject({ newChatCapStatus: 'NONE', newChatQuotaTotal: 100, newChatQuotaUsed: 10 });

    socket.newChatCap = { total_quota: 100, used_quota: 81, capping_status: 'FIRST_WARNING' };
    await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_INTERVAL_MS - 1);
    expect(socket.fetchNewChatMessageCap).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.fetchNewChatMessageCap).toHaveBeenCalledTimes(2);
    expect(session.view()).toMatchObject({ newChatCapStatus: 'FIRST_WARNING', newChatQuotaUsed: 81 });
    // Sem restrição ativa, o poll não consulta o timelock.
    expect(socket.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1);

    // Com restrição ativa, o poll também confere se ela acabou.
    socket.emitConnection({ reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date(T0 + 3_600_000) } });
    await vi.advanceTimersByTimeAsync(ACCOUNT_POLL_INTERVAL_MS);
    expect(socket.fetchNewChatMessageCap).toHaveBeenCalledTimes(3);
    expect(socket.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(2);
    expect(session.view().restrictionActive).toBe(false); // o fake devolve "sem restrição": suspensa

    socket.emitClose(440);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(baseline);
    await vi.advanceTimersByTimeAsync(3 * ACCOUNT_POLL_INTERVAL_MS);
    expect(socket.fetchNewChatMessageCap).toHaveBeenCalledTimes(3);
  });

  it('consultas que falham ou não respondem não derrubam a sessão', async () => {
    vi.useFakeTimers({ now: T0 });
    const { session, last } = makeSession();
    await session.start();
    const baseline = vi.getTimerCount();
    const socket = last();
    socket.fetchAccountReachoutTimelock.mockImplementation(() => new Promise<never>(() => undefined));
    socket.fetchNewChatMessageCap.mockImplementation(() => {
      throw new Error('GraphQL server error: not eligible');
    });
    socket.open();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.view()).toMatchObject({ status: 'connected', ...NO_SIGNALS });
    expect(vi.getTimerCount()).toBe(baseline + 1); // só o poll de 30 min (o timeout da consulta disparou e foi limpo)
    await session.shutdown();
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it('402 com code/expire: TEMPORARILY_BANNED, sem reconexão automática e sem subir antes de banEndsAt', async () => {
    vi.useFakeTimers({ now: T0 });
    const { session, sockets, published, meta, last } = makeSession();
    await session.start();
    const baseline = vi.getTimerCount();
    last().open();
    await vi.advanceTimersByTimeAsync(0);
    published.length = 0;

    last().emitClose(402, { reason: '402', code: '101', expire: '7200' });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.view()).toMatchObject({
      status: 'disconnected',
      connected: false,
      lastError: 'TEMPORARILY_BANNED',
      banReasonCode: 101,
      banEndsAt: iso(T0 + 7_200_000),
    });
    // Nenhum estado intermediário publicado (ex.: banido mas ainda "connected").
    expect(published.length).toBeGreaterThan(0);
    for (const view of published) expect(view).toMatchObject({ status: 'disconnected', lastError: 'TEMPORARILY_BANNED' });
    expect(meta.accountState).toMatchObject({ hardStop: 'TEMPORARILY_BANNED', retryNotBefore: iso(T0 + 7_200_000) });

    await vi.advanceTimersByTimeAsync(7_200_000 - 1);
    expect(sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(baseline); // nem reconexão agendada nem poll
    expect(session.mayStart('lazy')).toBe(false);
    expect(session.mayStart('boot')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.mayStart('lazy')).toBe(true);
    expect(sockets).toHaveLength(1); // passou do prazo, mas só sobe sob demanda

    await session.start();
    last().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.view()).toMatchObject({ status: 'connected', lastError: null, banReasonCode: null, banEndsAt: null });
    expect(meta.accountState?.hardStop).toBeNull();
  });

  it('402 sem expire: segura reconexões por 1 h', async () => {
    vi.useFakeTimers({ now: T0 });
    const { session, last } = makeSession();
    await session.start();
    last().emitClose(402, { reason: '402' });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.view()).toMatchObject({ lastError: 'TEMPORARILY_BANNED', banEndsAt: null, banReasonCode: null });
    await vi.advanceTimersByTimeAsync(3_600_000 - 1);
    expect(session.mayStart('lazy')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.mayStart('lazy')).toBe(true);
  });

  it.each([
    [403, 'LOCKED'],
    [406, 'BANNED'],
  ] as const)('%s → %s: para sem reconectar nem apagar credenciais; nunca no boot, sob demanda a cada 10 min', async (code, lastError) => {
    vi.useFakeTimers({ now: T0 });
    const { session, sockets, last } = makeSession();
    await session.start();
    last().open();
    await vi.advanceTimersByTimeAsync(0);
    last().emitClose(code, { reason: String(code) });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.view()).toMatchObject({ status: 'disconnected', lastError, banEndsAt: null });
    expect(session.hasPairedCreds()).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(1);
    expect(session.mayStart('lazy')).toBe(false);
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(session.mayStart('lazy')).toBe(true);
    expect(session.mayStart('boot')).toBe(false);
  });

  it('estado salvo em meta.json volta no construtor (restart durante um banimento)', () => {
    const { session } = makeSession({
      accountState: {
        restrictionActive: true,
        restrictionEndsAt: '2026-11-26T00:00:00.000Z',
        restrictionType: 'DEFAULT',
        newChatCapStatus: 'CAPPED',
        newChatQuotaTotal: 50,
        newChatQuotaUsed: 50,
        newChatCycleEndsAt: '2026-11-30T00:00:00.000Z',
        banReasonCode: 101,
        banEndsAt: '2099-01-01T00:00:00.000Z',
        hardStop: 'TEMPORARILY_BANNED',
        retryNotBefore: '2099-01-01T00:00:00.000Z',
      },
    });
    expect(session.view()).toMatchObject({
      lastError: 'TEMPORARILY_BANNED',
      restrictionActive: true,
      newChatCapStatus: 'CAPPED',
      banEndsAt: '2099-01-01T00:00:00.000Z',
    });
    expect(session.mayStart('boot')).toBe(false);
  });
});

describe('SessionManager: WHATSAPP_INSTANCE_STATE, acks 463 e persistência', () => {
  let harness: ManagerHarness;

  afterEach(async () => {
    await harness.cleanup();
  });

  const connect = async (id = 'inst-1') => {
    await harness.manager.create({ id, name: 'Inst', tenantId: 'tenant-1', webhookUrl: 'http://api/webhook' });
    await tick();
    harness.lastSocket().open();
    await tick(10);
    return harness.lastSocket();
  };

  const stateOf = (index: number) => harness.stateEvents[index]!.event;

  it('ack 463: FAILED + error/errorText, consulta a restrição e publica UM estado, depois do ack; nunca reenvia', async () => {
    harness = await makeManager();
    const socket = await connect();
    expect(socket.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1); // no connect
    const before = harness.stateEvents.length;
    const allBefore = harness.allEvents.length;

    socket.reachoutTimelock = { isActive: true, timeEnforcementEnds: new Date('2026-11-26T15:30:00.000Z'), enforcementType: 'DEFAULT' };
    socket.ev.emit('messages.update', [ack463('WAMSG9')]);
    await tick(10);

    const update = harness.events.at(-1)!.event;
    expect(update).toMatchObject({ event: 'WHATSAPP_MESSAGES_UPDATE', instanceId: 'inst-1', tenantId: 'tenant-1' });
    expect((update.payload as { raw: { updates: unknown[] } }).raw.updates).toEqual([
      {
        key: { id: 'WAMSG9', remoteJid: '5511977776666@s.whatsapp.net', fromMe: true },
        update: { status: 'FAILED', messageTimestamp: expect.any(Number), error: '463', errorText: 'Your account has been restricted' },
      },
    ]);
    expect(socket.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(2);
    expect(socket.sendMessage).not.toHaveBeenCalled();

    expect(harness.stateEvents).toHaveLength(before + 1);
    const state = harness.stateEvents.at(-1)!;
    expect(state.url).toBe('http://api/webhook');
    expect(state.event).toEqual({
      event: 'WHATSAPP_INSTANCE_STATE',
      instanceId: 'inst-1',
      tenantId: 'tenant-1',
      payload: {
        restrictionActive: true,
        restrictionEndsAt: '2026-11-26T15:30:00.000Z',
        restrictionType: 'DEFAULT',
        newChatCapStatus: null,
        newChatQuotaTotal: null,
        newChatQuotaUsed: null,
        newChatCycleEndsAt: null,
        banReasonCode: null,
        banEndsAt: null,
        firstConnectedAt: expect.any(String),
        lastError: null,
        status: 'connected',
        connected: true,
        phoneNumber: '5511988887777',
        timestamp: expect.any(Number),
      },
    });
    for (const value of Object.values(state.event.payload)) expect(value === null || typeof value !== 'object').toBe(true);
    const newEvents = harness.allEvents.slice(allBefore).map((entry) => entry.event.event);
    expect(newEvents).toEqual(['WHATSAPP_MESSAGES_UPDATE', 'WHATSAPP_INSTANCE_STATE']);

    // Outro 463 com a mesma restrição: consulta de novo, ack vai, estado não se repete.
    socket.ev.emit('messages.update', [ack463('WAMSG10')]);
    await tick(10);
    expect(socket.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(3);
    expect(harness.stateEvents).toHaveLength(before + 1);
    expect(harness.manager.get('inst-1')).toMatchObject({ restrictionActive: true, restrictionEndsAt: '2026-11-26T15:30:00.000Z' });
  });

  it('reachoutTimeLock da notificação → campos + evento; repetido → nada; suspensão → limpa + evento', async () => {
    let now = T0;
    harness = await makeManager({ now: () => now });
    const socket = await connect();
    const before = harness.stateEvents.length;

    socket.emitConnection({ reachoutTimeLock: { isActive: true, enforcementType: 'BIZ_QUALITY' } });
    await tick();
    expect(harness.stateEvents).toHaveLength(before + 1);
    expect(stateOf(before).payload).toMatchObject({
      restrictionActive: true,
      restrictionEndsAt: iso(T0 + 60_000), // sem expiração: agora + 60 s
      restrictionType: 'BIZ_QUALITY',
    });

    now += 10_000;
    socket.emitConnection({ reachoutTimeLock: { isActive: true, enforcementType: 'BIZ_QUALITY' } });
    await tick();
    expect(harness.stateEvents).toHaveLength(before + 1);

    socket.emitConnection({ reachoutTimeLock: { isActive: false, enforcementType: 'DEFAULT' } });
    await tick();
    expect(harness.stateEvents).toHaveLength(before + 2);
    expect(stateOf(before + 1).payload).toMatchObject({ restrictionActive: false, restrictionEndsAt: null, restrictionType: null });
    expect(harness.manager.get('inst-1')).toMatchObject({ restrictionActive: false, restrictionEndsAt: null });
  });

  it('message-capping.update → campos + evento (deduplicado)', async () => {
    harness = await makeManager();
    const socket = await connect();
    const before = harness.stateEvents.length;
    const cap = { total_quota: 50, used_quota: '41', capping_status: 'FIRST_WARNING', cycle_end_timestamp: '1764633600' };

    socket.ev.emit('message-capping.update', cap);
    socket.ev.emit('message-capping.update', { ...cap });
    await tick();
    expect(harness.stateEvents).toHaveLength(before + 1);
    expect(stateOf(before).payload).toMatchObject({
      newChatCapStatus: 'FIRST_WARNING',
      newChatQuotaTotal: 50,
      newChatQuotaUsed: 41,
      newChatCycleEndsAt: '2025-12-02T00:00:00.000Z',
    });

    socket.ev.emit('message-capping.update', { ...cap, used_quota: 50, capping_status: 'CAPPED' });
    await tick();
    expect(harness.stateEvents).toHaveLength(before + 2);
    expect(stateOf(before + 1).payload).toMatchObject({ newChatCapStatus: 'CAPPED', newChatQuotaUsed: 50 });
  });

  it('status/lastError também publicam, sem duplicar; QRs novos não geram evento', async () => {
    harness = await makeManager();
    await harness.manager.create({ id: 'q', name: 'Q', tenantId: 'tenant-1', webhookUrl: 'http://api/webhook' });
    await tick();
    const socket = harness.lastSocket();
    socket.emitQr('ref-1');
    await tick();
    socket.emitQr('ref-2');
    await tick();
    expect(harness.stateEvents).toHaveLength(1);
    expect(stateOf(0).payload).toMatchObject({ status: 'disconnected', connected: false, lastError: null });

    socket.open();
    await tick(10);
    expect(harness.stateEvents).toHaveLength(2);
    expect(stateOf(1).payload).toMatchObject({ status: 'connected', connected: true, firstConnectedAt: expect.any(String) });
  });

  it('402 publica banimento uma vez (já desconectado) e GET status não sobe a sessão antes de banEndsAt', async () => {
    let now = T0;
    harness = await makeManager({ pairedAuth: true, now: () => now });
    const socket = await connect('ban');
    const before = harness.stateEvents.length;

    socket.emitClose(402, { reason: '402', code: '103', expire: '600' });
    await tick();
    expect(harness.stateEvents).toHaveLength(before + 1);
    expect(stateOf(before).payload).toMatchObject({
      status: 'disconnected',
      connected: false,
      lastError: 'TEMPORARILY_BANNED',
      banReasonCode: 103,
      banEndsAt: iso(T0 + 600_000),
    });

    await harness.manager.qrStatus('ban');
    await harness.manager.create({ id: 'ban', name: 'Inst', tenantId: 'tenant-1', webhookUrl: 'http://api/webhook' });
    await tick();
    expect(harness.sockets).toHaveLength(1);

    now += 600_000;
    await harness.manager.qrStatus('ban');
    await tick();
    expect(harness.sockets).toHaveLength(2);
  });

  it('boot respeita o bloqueio salvo: 403/406 nunca; 402 só depois do prazo', async () => {
    harness = await makeManager();
    const registry = new InstanceRegistry(harness.dataDir);
    const base = { name: 'x', tenantId: 'tenant-1', webhookUrl: null, createdAt: '2026-01-01T00:00:00.000Z' };
    const blocked = (hardStop: 'LOCKED' | 'TEMPORARILY_BANNED', retryNotBefore: string) => ({
      ...NO_SIGNALS,
      hardStop,
      retryNotBefore,
    });
    await registry.save({ ...base, id: 'locked', accountState: blocked('LOCKED', '2000-01-01T00:00:00.000Z') });
    await registry.save({ ...base, id: 'banned-future', accountState: blocked('TEMPORARILY_BANNED', '2099-01-01T00:00:00.000Z') });
    await registry.save({ ...base, id: 'banned-past', accountState: blocked('TEMPORARILY_BANNED', '2000-01-01T00:00:00.000Z') });
    for (const id of ['locked', 'banned-future', 'banned-past']) {
      await mkdir(registry.authDirFor(id), { recursive: true });
      await writeFile(path.join(registry.authDirFor(id), 'creds.json'), JSON.stringify({ registered: true }));
    }
    await harness.manager.shutdown();

    harness = await makeManager({ dataDir: harness.dataDir });
    await tick();
    expect(harness.sockets).toHaveLength(1); // só banned-past
    expect(harness.manager.get('locked')).toMatchObject({ status: 'disconnected', lastError: 'LOCKED' });
    expect(harness.manager.get('banned-future')).toMatchObject({ lastError: 'TEMPORARILY_BANNED' });
  });

  it('firstConnectedAt: gravado no primeiro open, sobrevive a reconexões e ao restart, zera em wipe/logout', async () => {
    let now = T0;
    harness = await makeManager({ now: () => now });
    const socket = await connect('fc');
    const metaPath = path.join(new InstanceRegistry(harness.dataDir).dirFor('fc'), 'meta.json');
    expect(harness.manager.get('fc')!.firstConnectedAt).toBe(iso(T0));

    now += 3_600_000;
    socket.emitClose(440);
    await tick();
    await harness.manager.qrStatus('fc');
    await tick();
    harness.lastSocket().open();
    await tick();
    expect(harness.sockets).toHaveLength(2);
    expect(harness.manager.get('fc')!.firstConnectedAt).toBe(iso(T0));

    await harness.manager.shutdown();
    expect(JSON.parse(await readFile(metaPath, 'utf8')).firstConnectedAt).toBe(iso(T0));
    // As credenciais falsas ficam só em memória: no disco fica um creds.json pareado, como no Baileys real.
    await writePairedCreds(harness.dataDir, 'fc');
    harness = await makeManager({ dataDir: harness.dataDir });
    expect(harness.manager.get('fc')!.firstConnectedAt).toBe(iso(T0));

    await harness.manager.wipe('fc');
    expect(harness.manager.get('fc')!.firstConnectedAt).toBeNull();
    await harness.manager.shutdown();
    expect(JSON.parse(await readFile(metaPath, 'utf8')).firstConnectedAt).toBeNull();

    await harness.manager.qrStatus('fc');
    await tick();
    harness.lastSocket().open();
    await tick();
    expect(harness.manager.get('fc')!.firstConnectedAt).not.toBeNull();
    await harness.manager.logout('fc');
    expect(harness.manager.get('fc')!.firstConnectedAt).toBeNull();

    await harness.manager.remove('fc');
    expect(await new InstanceRegistry(harness.dataDir).load()).toEqual([]);
  });

  it('boot sem credenciais pareadas descarta firstConnectedAt e sinais de um vínculo anterior', async () => {
    harness = await makeManager();
    const registry = new InstanceRegistry(harness.dataDir);
    // Processo morreu entre apagar as credenciais e regravar o meta.json: data e bloqueio antigos ficaram.
    await registry.save({
      id: 'orphan',
      name: 'x',
      tenantId: 'tenant-1',
      webhookUrl: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      firstConnectedAt: '2025-01-01T00:00:00.000Z',
      firstConnectedCredsId: 'a'.repeat(32),
      accountState: { ...NO_SIGNALS, restrictionActive: true, hardStop: 'LOCKED', retryNotBefore: '2099-01-01T00:00:00.000Z' },
    });
    await harness.manager.shutdown();

    harness = await makeManager({ dataDir: harness.dataDir });
    expect(harness.manager.get('orphan')).toMatchObject({ firstConnectedAt: null, restrictionActive: false, lastError: null });
    const saved = JSON.parse(await readFile(path.join(registry.dirFor('orphan'), 'meta.json'), 'utf8'));
    expect(saved).toMatchObject({ firstConnectedAt: null, firstConnectedCredsId: null });
    expect(saved.accountState).toBeUndefined();
    // E o QR sobe normalmente (sem o bloqueio LOCKED que era do vínculo anterior).
    await harness.manager.qrStatus('orphan');
    await tick();
    expect(harness.sockets).toHaveLength(1);
  });

  it('QR consultado durante o delete não deixa socket órfão da instância apagada', async () => {
    harness = await makeManager();
    await harness.manager.create({ id: 'gone', name: 'x', tenantId: 'tenant-1', webhookUrl: null });
    await tick();
    expect(harness.sockets).toHaveLength(1);
    // Segura o apagamento das credenciais: socket já fechado, instância ainda registrada.
    const registry = (harness.manager as unknown as { registry: InstanceRegistry }).registry;
    const wipeAuth = registry.wipeAuth.bind(registry);
    let release: () => void = () => undefined;
    let wiping = false;
    registry.wipeAuth = async (id) => {
      wiping = true;
      await new Promise<void>((resolve) => (release = resolve));
      return wipeAuth(id);
    };
    const removal = harness.manager.remove('gone');
    for (let index = 0; index < 100 && !wiping; index += 1) await tick(1);
    expect(wiping).toBe(true);
    expect(harness.manager.get('gone')).not.toBeNull();
    const polled = harness.manager.qrStatus('gone'); // o web consulta o QR a cada 4 s
    release();
    await polled;
    await removal;
    await tick(10);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.manager.get('gone')).toBeNull();
  });

  it('remove não publica estado nem recria meta.json', async () => {
    harness = await makeManager();
    await connect('del');
    const before = harness.stateEvents.length;
    await harness.manager.remove('del');
    await tick();
    expect(harness.stateEvents).toHaveLength(before);
    expect(await new InstanceRegistry(harness.dataDir).load()).toEqual([]);
  });
});

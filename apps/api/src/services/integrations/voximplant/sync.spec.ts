import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HandledError } from '../../../utils/http-validation';
import type { VoxCallRecord } from './client';

type ConnectionRow = {
  tenantId: string;
  revision: string;
  callsSyncedThrough: Date | null;
  callsSyncedAt: Date | null;
  callsSyncError: string | null;
  callsSyncLeaseUntil: Date | null;
};

const state = vi.hoisted(() => ({
  connection: null as ConnectionRow | null,
  /** Revisão vista pelo FOR SHARE (muda quando o teste simula a troca de conta). */
  liveRevision: '',
  writes: 0,
  campaigns: [] as unknown[],
  client: {
    campaigns: vi.fn(),
    historyPage: vi.fn(),
  },
}));

vi.mock('./connection', () => ({ clientForConnection: () => state.client }));
vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('../../../lib/prisma', () => {
  const connection = {
    findUnique: vi.fn(async () => (state.connection ? { ...state.connection } : null)),
    findMany: vi.fn(async () => (state.connection ? [{ tenantId: state.connection.tenantId }] : [])),
    updateMany: vi.fn(async ({ where, data }: { where: { OR?: unknown }; data: Partial<ConnectionRow> }) => {
      const row = state.connection;
      if (!row) return { count: 0 };
      if (where.OR) {
        const lease = row.callsSyncLeaseUntil;
        const now = data.callsSyncLeaseUntil!.getTime() - 10 * 60_000;
        if (lease && lease.getTime() >= now) return { count: 0 };
      }
      Object.assign(row, data);
      return { count: 1 };
    }),
    update: vi.fn(async ({ data }: { data: Partial<ConnectionRow> }) => Object.assign(state.connection!, data)),
  };
  const tx = {
    $queryRaw: vi.fn(async () => [{ revision: state.liveRevision }]),
    $executeRaw: vi.fn(async () => {
      state.writes += 1;
      return 1;
    }),
    voximplantCampaign: { upsert: vi.fn(async (args: unknown) => state.campaigns.push(args)) },
    voximplantConnection: connection,
  };
  return {
    prisma: {
      voximplantConnection: connection,
      $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => run(tx)),
    },
  };
});

import { syncVoximplantTenant } from './sync';

const DAY = 86_400_000;
const NOW = new Date('2026-12-11T18:00:00Z');
const call = (id: number, startedAt: Date): VoxCallRecord => ({
  voxCallId: id, startedAt, campaign: { family: 'automated', id: 3902 }, phone: '5511900000000', attempt: 1,
  durationSeconds: 30, dialingSeconds: 10, completionCode: 'Call_Answered', scenarioSuccess: true,
  hangupInitiator: 'client', costMicros: 2_000, processing: false, variables: null,
});

function connect(overrides: Partial<ConnectionRow> = {}) {
  state.connection = {
    tenantId: 'tenant-1', revision: 'rev-1', callsSyncedThrough: null, callsSyncedAt: null,
    callsSyncError: null, callsSyncLeaseUntil: null, ...overrides,
  };
  state.liveRevision = state.connection.revision;
}

describe('sincronização do histórico da Vox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.writes = 0;
    state.campaigns = [];
    state.client.campaigns.mockResolvedValue({ items: [], hasNext: false });
    state.client.historyPage.mockResolvedValue({ items: [], nextCursor: null });
    vi.stubEnv('VOXIMPLANT_BACKFILL_DAYS', '3');
  });

  it('copia o histórico em fatias de um dia, segue o cursor e avança a marca a cada fatia', async () => {
    connect();
    state.client.campaigns.mockImplementation(async ({ family }: { family: string }) => ({
      items: family === 'automated' ? [{ id: 3902, name: 'Paraipaba', status: 'started' }] : [], hasNext: false,
    }));
    state.client.historyPage
      .mockResolvedValueOnce({ items: [call(1, new Date(NOW.getTime() - 3 * DAY))], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [call(2, new Date(NOW.getTime() - 3 * DAY + 1))], nextCursor: null });

    const result = await syncVoximplantTenant('tenant-1', { now: () => NOW });

    expect(result).toEqual({ status: 'done', calls: 2, campaigns: 1, syncedThrough: NOW, complete: true });
    const windows = state.client.historyPage.mock.calls.map(([args]) => [args.from.toISOString(), args.to.toISOString(), args.cursor]);
    expect(windows).toEqual([
      ['2026-12-08T18:00:00.000Z', '2026-12-09T18:00:00.000Z', null],
      ['2026-12-08T18:00:00.000Z', '2026-12-09T18:00:00.000Z', 'c1'],
      ['2026-12-09T18:00:00.000Z', '2026-12-10T18:00:00.000Z', null],
      ['2026-12-10T18:00:00.000Z', '2026-12-11T18:00:00.000Z', null],
    ]);
    expect(state.writes).toBe(2);
    expect(state.campaigns).toHaveLength(1);
    expect(state.connection).toMatchObject({
      callsSyncedThrough: NOW, callsSyncedAt: NOW, callsSyncError: null, callsSyncLeaseUntil: null,
    });
  });

  it('relê as últimas horas a partir da marca, porque a Vox ainda recalcula custos', async () => {
    connect({ callsSyncedThrough: new Date(NOW.getTime() - 5 * 60_000) });
    await syncVoximplantTenant('tenant-1', { now: () => NOW });
    const [[first]] = state.client.historyPage.mock.calls;
    expect(first.from.toISOString()).toBe('2026-12-11T14:55:00.000Z');
    expect(first.to).toEqual(NOW);
  });

  it('guarda o erro e mantém a marca da última fatia completa quando a Vox falha', async () => {
    connect();
    state.client.historyPage
      .mockResolvedValueOnce({ items: [call(1, new Date(NOW.getTime() - 3 * DAY))], nextCursor: null })
      .mockRejectedValueOnce(new HandledError({ status: 503, code: 'VOX_RATE_LIMIT', message: 'limite' }));

    const result = await syncVoximplantTenant('tenant-1', { now: () => NOW });

    expect(result).toEqual({ status: 'failed', code: 'VOX_RATE_LIMIT' });
    expect(state.connection).toMatchObject({
      callsSyncedThrough: new Date(NOW.getTime() - 2 * DAY), callsSyncedAt: null,
      callsSyncError: 'VOX_RATE_LIMIT', callsSyncLeaseUntil: null,
    });
  });

  it('não roda duas vezes ao mesmo tempo para o mesmo tenant', async () => {
    connect({ callsSyncLeaseUntil: new Date(NOW.getTime() + 60_000) });
    await expect(syncVoximplantTenant('tenant-1', { now: () => NOW })).resolves.toEqual({ status: 'skipped' });
    expect(state.client.campaigns).not.toHaveBeenCalled();
  });

  it('para sem gravar quando a conta é trocada no meio da rodada', async () => {
    connect();
    state.client.historyPage.mockImplementationOnce(async () => {
      state.liveRevision = 'rev-2';
      return { items: [call(1, new Date(NOW.getTime() - 3 * DAY))], nextCursor: null };
    });

    await expect(syncVoximplantTenant('tenant-1', { now: () => NOW })).resolves.toEqual({ status: 'skipped' });
    expect(state.writes).toBe(0);
    expect(state.connection).toMatchObject({ callsSyncedThrough: null, callsSyncError: null, callsSyncLeaseUntil: null });
  });
});

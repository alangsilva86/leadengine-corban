import { Prisma } from '@prisma/client';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { HandledError } from '../../../utils/http-validation';
import { type CampaignFamily, type VoxCallRecord, VoximplantClient } from './client';
import { clientForConnection } from './connection';

/**
 * Cópia do histórico de ligações da Vox para o banco.
 *
 * A Vox entrega no máximo 50 ligações por página e não tem endpoint de estatística, então os números do painel saem
 * daqui (voximplant_calls), não de consultas ao vivo. O histórico é lido em fatias de um dia, da mais antiga para a
 * mais nova; `callsSyncedThrough` só avança quando a fatia inteira foi gravada, e cada rodada relê as últimas horas
 * porque a Vox ainda calcula o custo de ligações recentes. A gravação é idempotente (chave: tenant + ID da ligação).
 *
 * Uma concessão (`callsSyncLeaseUntil`) garante que só uma instância da API sincroniza o tenant por vez. Cada página
 * é gravada sob FOR SHARE na linha da conexão: se o administrador trocar de conta no meio da rodada, a troca espera a
 * página terminar, apaga o que é da conta antiga e esta rodada para ao ver a revisão nova.
 */

const DAY_MS = 86_400_000;
const LEASE_MS = 10 * 60_000;
/** Ligações recentes podem ter o custo recalculado pela Vox. */
const OVERLAP_MS = 3 * 3_600_000;
/** Teto de páginas por rodada (50 ligações cada), para não esgotar o limite de consultas da Vox. */
const PAGE_BUDGET = 400;
const DEFAULT_INTERVAL_MS = 5 * 60_000;
const MIN_INTERVAL_MS = 60_000;
const FAMILIES: CampaignFamily[] = ['automated', 'dialer', 'agent'];

const backfillDays = (): number => {
  const value = Number(process.env.VOXIMPLANT_BACKFILL_DAYS);
  return Number.isInteger(value) && value >= 1 && value <= 365 ? value : 30;
};

export type VoxSyncResult =
  | { status: 'skipped' }
  | { status: 'done'; calls: number; campaigns: number; syncedThrough: Date | null; complete: boolean }
  | { status: 'failed'; code: string };

class RevisionChanged extends Error {}

type Deps = { now?: () => Date; send?: typeof fetch };

async function acquireLease(tenantId: string, now: Date): Promise<boolean> {
  const { count } = await prisma.voximplantConnection.updateMany({
    where: { tenantId, OR: [{ callsSyncLeaseUntil: null }, { callsSyncLeaseUntil: { lt: now } }] },
    data: { callsSyncLeaseUntil: new Date(now.getTime() + LEASE_MS) },
  });
  return count === 1;
}

/** Grava sob FOR SHARE na conexão e confere que a conta ainda é a mesma desta rodada. */
async function writeForRevision<T>(tenantId: string, revision: string, run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ revision: string }[]>`
      SELECT "revision" FROM "voximplant_connections" WHERE "tenantId" = ${tenantId} FOR SHARE
    `;
    if (row?.revision !== revision) throw new RevisionChanged();
    return run(tx);
  }, { timeout: 20_000 });
}

function upsertCalls(tx: Prisma.TransactionClient, tenantId: string, calls: VoxCallRecord[]) {
  const rows = calls.map((call) => Prisma.sql`(
    ${tenantId}, ${BigInt(call.voxCallId)}, ${call.campaign?.family ?? null}, ${call.campaign?.id ?? null},
    ${call.startedAt}, ${call.phone}, ${call.attempt}, ${call.durationSeconds}, ${call.dialingSeconds},
    ${call.completionCode}, ${call.scenarioSuccess}, ${call.hangupInitiator},
    ${call.costMicros === null ? null : BigInt(call.costMicros)}, ${call.processing},
    ${call.variables === null ? null : JSON.stringify(call.variables)}::jsonb, NOW()
  )`);
  return tx.$executeRaw`
    INSERT INTO "voximplant_calls" (
      "tenantId", "voxCallId", "campaignFamily", "campaignId", "startedAt", "phone", "attempt", "durationSeconds",
      "dialingSeconds", "completionCode", "scenarioSuccess", "hangupInitiator", "costMicros", "processing",
      "variables", "syncedAt"
    ) VALUES ${Prisma.join(rows)}
    ON CONFLICT ("tenantId", "voxCallId") DO UPDATE SET
      "campaignFamily" = EXCLUDED."campaignFamily", "campaignId" = EXCLUDED."campaignId",
      "startedAt" = EXCLUDED."startedAt", "phone" = EXCLUDED."phone", "attempt" = EXCLUDED."attempt",
      "durationSeconds" = EXCLUDED."durationSeconds", "dialingSeconds" = EXCLUDED."dialingSeconds",
      "completionCode" = EXCLUDED."completionCode", "scenarioSuccess" = EXCLUDED."scenarioSuccess",
      "hangupInitiator" = EXCLUDED."hangupInitiator", "costMicros" = EXCLUDED."costMicros",
      "processing" = EXCLUDED."processing", "variables" = EXCLUDED."variables", "syncedAt" = NOW()
  `;
}

async function syncCampaigns(client: VoximplantClient, tenantId: string, revision: string): Promise<number> {
  let total = 0;
  for (const family of FAMILIES) {
    for (let page = 1; page <= 50; page += 1) {
      const { items, hasNext } = await client.campaigns({ family, page });
      if (items.length) {
        await writeForRevision(tenantId, revision, (tx) => Promise.all(items.map((campaign) => tx.voximplantCampaign.upsert({
          where: { tenantId_family_id: { tenantId, family, id: campaign.id } },
          create: { tenantId, family, id: campaign.id, title: campaign.name, status: campaign.status },
          update: { title: campaign.name, status: campaign.status },
        }))));
      }
      total += items.length;
      if (!hasNext) break;
    }
  }
  return total;
}

async function runSync(tenantId: string, { now = () => new Date(), send }: Deps): Promise<VoxSyncResult> {
  const connection = await prisma.voximplantConnection.findUnique({ where: { tenantId } });
  if (!connection) return { status: 'skipped' };
  const { revision } = connection;
  const client = clientForConnection(connection, send);

  const campaigns = await syncCampaigns(client, tenantId, revision);

  const startedAt = now();
  let windowStart = connection.callsSyncedThrough
    ? new Date(connection.callsSyncedThrough.getTime() - OVERLAP_MS)
    : new Date(startedAt.getTime() - backfillDays() * DAY_MS);
  let syncedThrough = connection.callsSyncedThrough;
  let budget = PAGE_BUDGET;
  let calls = 0;

  while (windowStart < startedAt && budget > 0) {
    const windowEnd = new Date(Math.min(windowStart.getTime() + DAY_MS, startedAt.getTime()));
    let cursor: string | null = null;
    let finished = false;
    while (budget > 0) {
      budget -= 1;
      const page = await client.historyPage({ from: windowStart, to: windowEnd, cursor });
      if (page.items.length) {
        await writeForRevision(tenantId, revision, (tx) => upsertCalls(tx, tenantId, page.items));
        calls += page.items.length;
      }
      if (!page.nextCursor) {
        finished = true;
        break;
      }
      cursor = page.nextCursor;
    }
    if (!finished) break;

    const through = syncedThrough && syncedThrough > windowEnd ? syncedThrough : windowEnd;
    await writeForRevision(tenantId, revision, (tx) => tx.voximplantConnection.update({
      where: { tenantId },
      data: { callsSyncedThrough: through, callsSyncLeaseUntil: new Date(now().getTime() + LEASE_MS) },
    }));
    syncedThrough = through;
    windowStart = windowEnd;
  }

  return { status: 'done', calls, campaigns, syncedThrough, complete: windowStart >= startedAt };
}

const errorCode = (error: unknown): string =>
  error instanceof HandledError && error.code.startsWith('VOX_') ? error.code : 'VOX_SYNC_FAILED';

/**
 * Uma rodada de sincronização do tenant. Devolve `skipped` sem conexão ou com outra rodada em andamento.
 * Nunca lança: o erro fica registrado em `callsSyncError` para a tela mostrar.
 */
export async function syncVoximplantTenant(tenantId: string, deps: Deps = {}): Promise<VoxSyncResult> {
  const now = deps.now ?? (() => new Date());
  if (!(await acquireLease(tenantId, now()))) return { status: 'skipped' };

  let result: VoxSyncResult;
  try {
    result = await runSync(tenantId, deps);
  } catch (error) {
    result = error instanceof RevisionChanged ? { status: 'skipped' } : { status: 'failed', code: errorCode(error) };
    if (result.status === 'failed') {
      logger.warn('integrations.voximplant.sync.failed', {
        tenantId, code: result.code, errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  const finished = result.status === 'done'
    ? { callsSyncedAt: now(), callsSyncError: null }
    : result.status === 'failed' ? { callsSyncError: result.code } : {};
  await prisma.voximplantConnection.updateMany({
    where: { tenantId }, data: { ...finished, callsSyncLeaseUntil: null },
  }).catch(() => undefined);

  if (result.status === 'done' && (result.calls > 0 || !result.complete)) {
    logger.info('integrations.voximplant.sync.done', {
      tenantId, calls: result.calls, campaigns: result.campaigns, complete: result.complete,
    });
  }
  return result;
}

const readIntervalMs = (): number => {
  const value = Number(process.env.VOXIMPLANT_SYNC_INTERVAL_MS);
  return Number.isFinite(value) && value >= MIN_INTERVAL_MS ? value : DEFAULT_INTERVAL_MS;
};

/** Rotina periódica (padrão dos outros workers da API): sincroniza cada tenant conectado, sem sobrepor rodadas. */
export const startVoximplantSyncWorker = (intervalMs: number = readIntervalMs()): (() => void) => {
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    void (async () => {
      const connections = await prisma.voximplantConnection.findMany({ select: { tenantId: true } });
      for (const { tenantId } of connections) await syncVoximplantTenant(tenantId);
    })()
      .catch((error: unknown) => {
        logger.warn('integrations.voximplant.sync.unavailable', { errorName: error instanceof Error ? error.name : typeof error });
      })
      .finally(() => {
        running = false;
      });
  };
  const first = setTimeout(run, 30_000);
  first.unref();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
};

import { getMetaConfig } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { isIntegrationSecretBoxConfigured } from '../../margens/secret-box';
import { createMetaGraphClient, type GraphFetch } from '../graph-client';
import { checkAssetHealth } from './health';

/**
 * Saúde das conexões da Meta: a cada 10 minutos verifica os ativos não verificados nas últimas 6 horas
 * (mesma verificação de "Verificar agora"). Sem META_APP_ID/SECRET não faz nada.
 */

export const HEALTH_TICK_MS = 10 * 60 * 1000;
export const HEALTH_STALE_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 50;

export const runMetaHealthTick = async (
  { now = new Date(), fetchImpl }: { now?: Date; fetchImpl?: GraphFetch } = {}
): Promise<{ checked: number; failed: number }> => {
  const config = getMetaConfig();
  // Sem o app da Meta ou sem a chave do cofre (tokens não abrem) não há o que verificar.
  if (!config || !isIntegrationSecretBoxConfigured()) return { checked: 0, failed: 0 };
  const client = createMetaGraphClient({ config, ...(fetchImpl ? { fetchImpl } : {}) });
  const staleBefore = new Date(now.getTime() - HEALTH_STALE_MS);
  const assets = await prisma.metaAsset.findMany({
    where: { OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: staleBefore } }] },
    orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } },
    take: BATCH_SIZE,
  });
  let failed = 0;
  for (const asset of assets) {
    try {
      await checkAssetHealth(client, asset, now);
    } catch (error) {
      failed += 1;
      logger.error('integrations.meta.health.failed', {
        tenantId: asset.tenantId,
        assetId: asset.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { checked: assets.length, failed };
};

export const startMetaHealthWorker = (): (() => void) => {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runMetaHealthTick();
    } catch (error) {
      logger.error('integrations.meta.health.tick_failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), HEALTH_TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
};

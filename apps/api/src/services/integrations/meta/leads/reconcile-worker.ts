import type { MetaAsset } from '@prisma/client';

import { getMetaConfig } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { getAssetLeadsToken, markAssetIssue, setLeadsReconnectHandler } from '../connection';
import { MetaGraphError } from '../errors';
import { fetchFormLeads, leadsGraphClient } from './graph';
import { enqueueGraphLeads, MAX_INTAKE_ATTEMPTS, processIntakes } from './intake';
import { classifyLeadsGraphError } from './issues';

/**
 * Reconciliação de leads (docs/meta-channels.md § 6): a cada 3h (primeira 2 min após o boot), para cada formulário
 * ligado de Página ACTIVE/NEEDS_ATTENTION, lê `GET /{form_id}/leads` desde o último lead (− 1h de folga; sem lead,
 * as últimas 24h), enfileira o que o webhook perdeu e tenta de novo os recebimentos PENDING/FAILED (até 10 vezes).
 * Sem META_APP_ID/SECRET não faz nada.
 */

export const RECONCILE_INTERVAL_MS = 3 * 60 * 60 * 1000;
export const RECONCILE_FIRST_RUN_MS = 2 * 60 * 1000;
const OVERLAP_MS = 60 * 60 * 1000;
const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RETRY_BATCH = 200;

export type ReconcileSummary = { forms: number; fetched: number; enqueued: number; retried: number; errors: number };

export const reconcileSince = (lastLeadAt: Date | null, now: Date): Date =>
  new Date((lastLeadAt ? lastLeadAt.getTime() : now.getTime() - DEFAULT_LOOKBACK_MS) - OVERLAP_MS);

export const runMetaLeadsReconcile = async (
  { now = new Date(), assetIds }: { now?: Date; assetIds?: string[] } = {}
): Promise<ReconcileSummary | null> => {
  if (!getMetaConfig()) return null;
  const summary: ReconcileSummary = { forms: 0, fetched: 0, enqueued: 0, retried: 0, errors: 0 };

  const assets = await prisma.metaAsset.findMany({
    where: {
      kind: 'FACEBOOK_PAGE',
      status: { in: ['ACTIVE', 'NEEDS_ATTENTION'] },
      ...(assetIds ? { id: { in: assetIds } } : {}),
    },
  });
  const byId = new Map<string, MetaAsset>(assets.map((asset) => [asset.id, asset]));
  if (byId.size === 0) return summary;
  const forms = await prisma.metaLeadForm.findMany({ where: { enabled: true, assetId: { in: [...byId.keys()] } } });

  for (const form of forms) {
    const asset = byId.get(form.assetId);
    if (!asset || asset.tenantId !== form.tenantId) continue;
    summary.forms += 1;
    try {
      const leads = await fetchFormLeads(leadsGraphClient(), getAssetLeadsToken(asset), form.formId, reconcileSince(form.lastLeadAt, now));
      summary.fetched += leads.length;
      summary.enqueued += await enqueueGraphLeads(form, leads, 'reconcile', now);
    } catch (error) {
      summary.errors += 1;
      if (error instanceof MetaGraphError) {
        const decision = classifyLeadsGraphError(error);
        if (decision.kind === 'blocked') {
          await markAssetIssue(asset.id, decision.issue, { detail: error.message.slice(0, 500) }).catch(() => null);
        }
      }
      logger.warn('integrations.meta.leads.reconcile.form_failed', {
        tenantId: form.tenantId,
        formId: form.formId,
        error: error instanceof MetaGraphError ? error.toTechnicalDetails() : error instanceof Error ? error.name : 'Error',
      });
      // Mesmo sem conseguir listar, os recebimentos já gravados ainda podem ser tentados.
    }

    const retry = await prisma.metaLeadIntake.findMany({
      where: { tenantId: form.tenantId, formId: form.formId, status: { in: ['PENDING', 'FAILED'] }, attempts: { lt: MAX_INTAKE_ATTEMPTS } },
      orderBy: { submittedAt: 'asc' },
      select: { id: true },
      take: RETRY_BATCH,
    });
    if (retry.length > 0) {
      await processIntakes(retry.map((intake) => intake.id));
      summary.retried += retry.length;
    }
  }

  logger.info('integrations.meta.leads.reconcile.done', summary);
  return summary;
};

export const startMetaLeadsReconcileWorker = (): (() => void) => {
  let running = false;
  let interval: NodeJS.Timeout | null = null;
  const tick = () => {
    if (running) return;
    running = true;
    runMetaLeadsReconcile()
      .catch((error: unknown) => logger.error('integrations.meta.leads.reconcile.failed', { error: error instanceof Error ? error.name : 'Error' }))
      .finally(() => {
        running = false;
      });
  };
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, RECONCILE_INTERVAL_MS);
    interval.unref?.();
  }, RECONCILE_FIRST_RUN_MS);
  first.unref?.();
  return () => {
    clearTimeout(first);
    if (interval) clearInterval(interval);
  };
};

// Reconectar uma Página (ou liberar leads) reconcilia os formulários dela na hora (connection/connect.ts).
setLeadsReconnectHandler((assetIds, now) => runMetaLeadsReconcile({ now, assetIds }));

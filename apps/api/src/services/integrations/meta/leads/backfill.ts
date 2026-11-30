import type { MetaAsset, MetaLeadForm } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { getAssetLeadsToken, markAssetIssue } from '../connection';
import { MetaGraphError } from '../errors';
import { fetchFormLeads, leadsGraphClient } from './graph';
import { enqueueGraphLeads, MAX_INTAKE_ATTEMPTS, processIntakes, runInBackground } from './intake';
import { classifyLeadsGraphError } from './issues';

/**
 * Importação dos últimos 90 dias de um formulário (docs/meta-channels.md § 2, item 7): desligada por padrão, mostra
 * antes quantos leads existem e pode ser feita a qualquer momento — e de novo, sem duplicar (`leadgenId` único).
 */

export const BACKFILL_DAYS = 90;
/** Contagem da prévia: até 20 páginas de 500 ids. */
const PREVIEW_PAGE_SIZE = 500;
const PREVIEW_MAX_PAGES = 20;

export const backfillSince = (now: Date) => new Date(now.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000);

/** Importações em andamento neste processo (uma por formulário). */
const running = new Set<string>();

export const isBackfillRunning = (formId: string) => running.has(formId);

export const previewBackfill = async (
  form: Pick<MetaLeadForm, 'formId'>,
  asset: MetaAsset,
  { now = new Date() }: { now?: Date } = {}
): Promise<{ available: number; since: string }> => {
  const since = backfillSince(now);
  const leads = await fetchFormLeads(leadsGraphClient(), getAssetLeadsToken(asset), form.formId, since, {
    fields: 'id',
    pageSize: PREVIEW_PAGE_SIZE,
    maxPages: PREVIEW_MAX_PAGES,
  });
  return { available: leads.length, since: since.toISOString() };
};

export const runBackfill = async (form: MetaLeadForm, asset: MetaAsset, { now = new Date() }: { now?: Date } = {}) => {
  try {
    const leads = await fetchFormLeads(leadsGraphClient(), getAssetLeadsToken(asset), form.formId, backfillSince(now));
    const enqueued = await enqueueGraphLeads(form, leads, 'backfill', now);
    // Inclui o que já estava esperando (webhook com falha, formulário desligado): tudo do formulário que não entrou.
    const waiting = await prisma.metaLeadIntake.findMany({
      where: { tenantId: form.tenantId, formId: form.formId, status: { in: ['PENDING', 'FAILED'] }, attempts: { lt: MAX_INTAKE_ATTEMPTS } },
      orderBy: { submittedAt: 'asc' },
      select: { id: true },
      take: 10_000,
    });
    const summary = await processIntakes(waiting.map((intake) => intake.id));
    await prisma.metaLeadForm.update({ where: { id: form.id }, data: { backfilledAt: new Date() } });
    logger.info('integrations.meta.leads.backfill.done', { tenantId: form.tenantId, formId: form.formId, found: leads.length, enqueued, ...summary });
    return { found: leads.length, enqueued, summary };
  } catch (error) {
    if (error instanceof MetaGraphError) {
      const decision = classifyLeadsGraphError(error);
      if (decision.kind === 'blocked') await markAssetIssue(asset.id, decision.issue, { detail: error.message.slice(0, 500) }).catch(() => null);
    }
    throw error;
  }
};

/** Dispara a importação em segundo plano. `false` = já há uma em andamento para o formulário. */
export const startBackfill = (form: MetaLeadForm, asset: MetaAsset, { now = new Date() }: { now?: Date } = {}): boolean => {
  if (running.has(form.formId)) return false;
  running.add(form.formId);
  runInBackground('backfill', async () => {
    try {
      await runBackfill(form, asset, { now });
    } finally {
      running.delete(form.formId);
    }
  });
  return true;
};

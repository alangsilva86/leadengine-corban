import { logger } from '../../../../config/logger';
import { parseGraphTime } from './graph';
import { ensureIntake, processIntake } from './intake';

/**
 * Lead Ads da Meta (docs/meta-channels.md § 5.2 e § 6 "Lead Ads"). Ponto de entrada do worker do webhook:
 * `handleLeadgenWebhookEvent`.
 */
export type LeadgenWebhookEvent = {
  tenantId: string;
  pageId: string;
  leadgenId: string;
  formId: string;
  adId: string | null;
  adgroupId: string | null;
  createdTime: number | null;
};

/**
 * Evento `leadgen` do webhook: grava o recebimento (idempotente pelo `leadgenId`) e processa. Erro transitório
 * (rede, limite da Meta, banco) sobe para o worker do webhook refazer; permissão/lead indisponível fica FAILED no
 * recebimento (a reconciliação tenta de novo) e não sobe.
 */
export const handleLeadgenWebhookEvent = async (event: LeadgenWebhookEvent): Promise<void> => {
  const { intake } = await ensureIntake({
    tenantId: event.tenantId,
    leadgenId: event.leadgenId,
    formId: event.formId,
    pageId: event.pageId,
    adId: event.adId,
    adsetId: event.adgroupId,
    source: 'webhook',
    submittedAt: parseGraphTime(event.createdTime) ?? new Date(),
  });
  if (intake.tenantId !== event.tenantId) {
    logger.warn('integrations.meta.leads.webhook.tenant_mismatch', { intakeId: intake.id, tenantId: event.tenantId });
    return;
  }
  await processIntake(intake.id, { rethrowTransient: true });
};

export { processIntake, processIntakes, processFormDisabledIntakes, ensureIntake, MAX_INTAKE_ATTEMPTS } from './intake';
export { syncLeadForms, serializeLeadForm, findFormForTenant, type MetaLeadFormView, type OwnerStrategy } from './forms';
export { previewBackfill, startBackfill, isBackfillRunning, BACKFILL_DAYS } from './backfill';
export { createTestLead, buildTestLeadProgress, type TestLeadProgress } from './test-lead';
export { runMetaLeadsReconcile, startMetaLeadsReconcileWorker } from './reconcile-worker';
export {
  suggestFieldMapping,
  completeFieldMapping,
  parseFieldMapping,
  parseQuestions,
  isValidTarget,
  isContactTarget,
  type CrmFieldTarget,
  type FieldMapping,
} from './mapping';
export { describeIntakeIssue } from './issues';

import type { MetaAsset, MetaLeadForm, MetaLeadIntake, Prisma } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { emitToTenant } from '../../../../lib/socket-registry';
import { getAssetLeadsToken, markAssetActive, markAssetIssue } from '../connection';
import { MetaGraphError } from '../errors';
import { applyLeadIntake, type ApplyLeadResult, type LeadSubmission } from './apply-lead';
import { syncLeadForms } from './forms';
import { fetchLead, leadsGraphClient, parseGraphTime, type GraphLead } from './graph';
import { classifyLeadsGraphError, type LeadIntakeErrorCode } from './issues';
import { applyFieldMapping, parseFieldMapping, parseQuestions, suggestFieldMapping, type GraphFieldData } from './mapping';

/**
 * Recebimento de leads do Lead Ads (docs/meta-channels.md § 6 "Lead Ads"):
 *
 *   leadgen (webhook) / importação / reconciliação / teste → MetaLeadIntake (PENDING, `leadgenId` único)
 *     → GET /{leadgen_id} com o token da Página (se ainda não temos as respostas)
 *     → formulário desligado: fica PENDING/FORM_DISABLED até ligarem (nada é perdido)
 *     → mapeamento → contato/lead/atividade/dono/consentimento numa transação (lock por tenant) → PROCESSED
 *     → realtime `leads.updated`.
 *
 * Erros da Graph: permissão/token → FAILED + problema no ativo (a reconciliação tenta de novo); lead indisponível →
 * FAILED; transitório → PENDING e, no webhook, o erro sobe para o worker refazer.
 */

export type IntakeSource = 'webhook' | 'backfill' | 'reconcile' | 'test';
export type ProcessIntakeOutcome = 'processed' | 'pending' | 'failed' | 'retry' | 'skipped';
export type ProcessIntakeOptions = {
  /** Webhook: erro transitório sobe (o worker do webhook refaz com backoff). Lotes: devolve 'retry'. */
  rethrowTransient?: boolean;
  now?: Date;
};

/** Tentativas antes de a reconciliação desistir de um recebimento. */
export const MAX_INTAKE_ATTEMPTS = 10;
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const;
const MAX_RACE_RETRIES = 3;

const lockKey = (tenantId: string) => `integrations:meta:leads:${tenantId}`;

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/** Só classe e código do erro: a mensagem de erro do Prisma reproduz os dados da escrita (nome, telefone). */
const describeError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return `${name}${typeof code === 'string' || typeof code === 'number' ? ` (${code})` : ''}`.slice(0, 200);
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/* ------------------------------------------------------------------------------------------------ criação */

/** Colunas do recebimento a partir do lead lido na Graph. */
export const intakeDataFromGraphLead = (lead: GraphLead) => ({
  adId: lead.ad_id ?? null,
  adName: lead.ad_name ?? null,
  adsetId: lead.adset_id ?? null,
  campaignId: lead.campaign_id ?? null,
  campaignName: lead.campaign_name ?? null,
  platform: lead.platform ?? null,
  isOrganic: typeof lead.is_organic === 'boolean' ? lead.is_organic : null,
  ...(parseGraphTime(lead.created_time ?? null) ? { submittedAt: parseGraphTime(lead.created_time ?? null)! } : {}),
  answers: {
    field_data: lead.field_data ?? [],
    custom_disclaimer_responses: lead.custom_disclaimer_responses ?? [],
  } as Prisma.InputJsonValue,
});

/** Cria o recebimento se ainda não existe (idempotente por `leadgenId`, inclusive em corrida). */
export const ensureIntake = async (
  data: Prisma.MetaLeadIntakeUncheckedCreateInput
): Promise<{ intake: MetaLeadIntake; created: boolean }> => {
  const existing = await prisma.metaLeadIntake.findUnique({ where: { leadgenId: data.leadgenId } });
  if (existing) return { intake: existing, created: false };
  try {
    return { intake: await prisma.metaLeadIntake.create({ data }), created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = await prisma.metaLeadIntake.findUnique({ where: { leadgenId: data.leadgenId } });
    if (!raced) throw error;
    return { intake: raced, created: false };
  }
};

/** Enfileira leads lidos da Graph (importação/reconciliação) já com as respostas; repetidos são ignorados. */
export const enqueueGraphLeads = async (
  form: Pick<MetaLeadForm, 'tenantId' | 'formId' | 'pageId'>,
  leads: readonly GraphLead[],
  source: IntakeSource,
  now = new Date()
): Promise<number> => {
  let created = 0;
  const valid = leads.filter((lead) => typeof lead?.id === 'string' && lead.id.length > 0);
  for (let index = 0; index < valid.length; index += 500) {
    const chunk = valid.slice(index, index + 500);
    const result = await prisma.metaLeadIntake.createMany({
      data: chunk.map((lead) => ({
        tenantId: form.tenantId,
        leadgenId: lead.id,
        formId: form.formId,
        pageId: form.pageId,
        source,
        submittedAt: now,
        ...intakeDataFromGraphLead(lead),
      })),
      skipDuplicates: true,
    });
    created += result.count;
  }
  return created;
};

/* ------------------------------------------------------------------------------------------------ processamento */

const markIntake = (intakeId: string, data: Prisma.MetaLeadIntakeUpdateInput) =>
  prisma.metaLeadIntake.update({ where: { id: intakeId }, data });

/** Formulário que ainda não conhecemos: sincroniza a Página; se a Meta não listar (arquivado), cria a linha mínima. */
const ensureFormRow = async (asset: MetaAsset, formId: string): Promise<MetaLeadForm> => {
  await syncLeadForms(asset);
  const synced = await prisma.metaLeadForm.findFirst({ where: { tenantId: asset.tenantId, formId } });
  if (synced) return synced;
  try {
    return await prisma.metaLeadForm.create({
      data: {
        tenantId: asset.tenantId,
        assetId: asset.id,
        pageId: asset.pageId,
        formId,
        name: `Formulário ${formId}`,
        status: 'UNKNOWN',
        enabled: false,
      },
    });
  } catch (error) {
    const raced = isUniqueViolation(error) ? await prisma.metaLeadForm.findUnique({ where: { formId } }) : null;
    if (raced && raced.tenantId === asset.tenantId) return raced;
    throw error;
  }
};

const handleGraphFailure = async (
  error: MetaGraphError,
  intake: MetaLeadIntake,
  asset: MetaAsset,
  options: ProcessIntakeOptions
): Promise<ProcessIntakeOutcome> => {
  const decision = classifyLeadsGraphError(error);
  const detail = error.message.slice(0, 500);
  if (decision.kind === 'blocked') {
    await markIntake(intake.id, { status: 'FAILED', errorCode: decision.issue, errorDetail: detail });
    try {
      await markAssetIssue(asset.id, decision.issue, { detail });
    } catch (markError) {
      logger.warn('integrations.meta.leads.mark_asset_failed', { assetId: asset.id, error: describeError(markError) });
    }
    logger.warn('integrations.meta.leads.intake.blocked', { tenantId: intake.tenantId, intakeId: intake.id, issue: decision.issue });
    return 'failed';
  }
  if (decision.kind === 'unavailable') {
    await markIntake(intake.id, { status: 'FAILED', errorCode: 'LEAD_UNAVAILABLE' satisfies LeadIntakeErrorCode, errorDetail: detail });
    return 'failed';
  }
  await markIntake(intake.id, { errorCode: 'META_TEMPORARY' satisfies LeadIntakeErrorCode, errorDetail: detail });
  if (options.rethrowTransient) throw error;
  return 'retry';
};

const buildSubmission = (intake: MetaLeadIntake, form: MetaLeadForm): LeadSubmission => {
  const answers = asRecord(intake.answers);
  const disclaimers = Array.isArray(answers.custom_disclaimer_responses)
    ? (answers.custom_disclaimer_responses as Array<{ checkbox_key?: unknown; is_checked?: unknown }>)
        .filter((item) => item && typeof item.checkbox_key === 'string')
        .map((item) => ({ key: item.checkbox_key as string, checked: item.is_checked === true || item.is_checked === '1' || item.is_checked === 'true' }))
    : [];
  return {
    intakeId: intake.id,
    leadgenId: intake.leadgenId,
    formId: form.formId,
    formName: form.name,
    adId: intake.adId ?? null,
    adName: intake.adName ?? null,
    adsetId: intake.adsetId ?? null,
    campaignId: intake.campaignId ?? null,
    campaignName: intake.campaignName ?? null,
    platform: intake.platform ?? null,
    isOrganic: intake.isOrganic === true,
    isTest: intake.isTest,
    submittedAt: intake.submittedAt,
    disclaimers,
  };
};

const emitRealtime = (tenantId: string, intakeId: string, applied: ApplyLeadResult) => {
  const envelope = { tenantId, source: 'meta_lead_ads', intakeId, lead: applied.lead, leadActivity: applied.leadActivity };
  try {
    emitToTenant(tenantId, 'leads.updated', envelope);
    emitToTenant(tenantId, 'leadActivities.new', envelope);
  } catch (error) {
    logger.error('integrations.meta.leads.realtime_failed', { tenantId, intakeId, error: describeError(error) });
  }
};

/**
 * Processa um recebimento. Pode ser chamado de novo a qualquer momento (webhook repetido, reconciliação, formulário
 * ligado): o que já está PROCESSED é ignorado, e a checagem é refeita dentro da transação com o lock do tenant.
 */
export const processIntake = async (intakeId: string, options: ProcessIntakeOptions = {}): Promise<ProcessIntakeOutcome> => {
  const now = options.now ?? new Date();
  let intake = await prisma.metaLeadIntake.findUnique({ where: { id: intakeId } });
  if (!intake || intake.status === 'PROCESSED') return 'skipped';

  let form = await prisma.metaLeadForm.findFirst({ where: { tenantId: intake.tenantId, formId: intake.formId } });
  const asset = await prisma.metaAsset.findFirst({
    where: form
      ? { id: form.assetId, tenantId: intake.tenantId }
      : { tenantId: intake.tenantId, kind: 'FACEBOOK_PAGE', pageId: intake.pageId },
  });
  if (!asset) {
    await markIntake(intake.id, { status: 'FAILED', errorCode: 'ASSET_NOT_FOUND' satisfies LeadIntakeErrorCode, attempts: { increment: 1 } });
    return 'failed';
  }
  intake = await markIntake(intake.id, { attempts: { increment: 1 } });

  try {
    if (!form) form = await ensureFormRow(asset, intake.formId);
    if (!intake.answers) {
      const lead = await fetchLead(leadsGraphClient(), getAssetLeadsToken(asset), intake.leadgenId);
      intake = await markIntake(intake.id, intakeDataFromGraphLead(lead));
      // Lemos um lead de verdade: se o ativo estava bloqueado para leads, o bloqueio acabou.
      if (asset.statusCode === 'LEADS_ACCESS_BLOCKED') {
        await markAssetActive(asset.id).catch((error: unknown) =>
          logger.warn('integrations.meta.leads.mark_asset_active_failed', { assetId: asset.id, error: describeError(error) })
        );
      }
    }
  } catch (error) {
    if (error instanceof MetaGraphError) return handleGraphFailure(error, intake, asset, options);
    throw error;
  }

  // Lead de teste é processado mesmo com o formulário desligado: é assim que se testa antes de ligar.
  if (!form.enabled && !intake.isTest) {
    await markIntake(intake.id, { status: 'PENDING', errorCode: 'FORM_DISABLED' satisfies LeadIntakeErrorCode, errorDetail: null });
    return 'pending';
  }

  const questions = parseQuestions(form.questions);
  const stored = parseFieldMapping(form.fieldMapping);
  const mapping = Object.keys(stored).length > 0 ? stored : suggestFieldMapping(questions);
  const mapped = applyFieldMapping({
    fieldData: (asRecord(intake.answers).field_data as GraphFieldData | undefined) ?? [],
    questions,
    mapping,
    locale: form.locale,
  });
  const submission = buildSubmission(intake, form);
  const currentForm = form;
  const currentIntake = intake;

  let applied: ApplyLeadResult | null = null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      applied = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${lockKey(currentIntake.tenantId)}))) AS l`;
        // De novo, já com o lock: o webhook e a reconciliação podem processar o mesmo lead ao mesmo tempo.
        const fresh = await tx.metaLeadIntake.findUnique({ where: { id: currentIntake.id }, select: { status: true } });
        if (fresh?.status === 'PROCESSED') return null;

        const result = await applyLeadIntake(tx, {
          tenantId: currentIntake.tenantId,
          form: currentForm,
          assetQueueId: asset.queueId ?? null,
          mapped,
          submission,
        });
        await tx.metaLeadIntake.update({
          where: { id: currentIntake.id },
          data: {
            status: 'PROCESSED',
            contactId: result.contactId,
            leadId: result.leadId,
            matchedExisting: result.matchedExisting,
            processedAt: now,
            errorCode: null,
            errorDetail: null,
          },
        });
        if (!currentIntake.isTest) {
          const latest = await tx.metaLeadForm.findUnique({ where: { id: currentForm.id }, select: { lastLeadAt: true } });
          const isNewer = !latest?.lastLeadAt || latest.lastLeadAt.getTime() < currentIntake.submittedAt.getTime();
          await tx.metaLeadForm.update({
            where: { id: currentForm.id },
            data: { leadsCount: { increment: 1 }, ...(isNewer ? { lastLeadAt: currentIntake.submittedAt } : {}) },
          });
        }
        return result;
      }, TRANSACTION_OPTIONS);
      break;
    } catch (error) {
      // Corrida com outro cadastro do mesmo telefone/e-mail (WhatsApp, outro lead): refaz, e a deduplicação acha o
      // contato que acabou de nascer.
      if (isUniqueViolation(error) && attempt < MAX_RACE_RETRIES) continue;
      await markIntake(currentIntake.id, { errorCode: 'PROCESSING_ERROR' satisfies LeadIntakeErrorCode, errorDetail: describeError(error) }).catch(
        () => undefined
      );
      logger.error('integrations.meta.leads.intake.failed', { tenantId: currentIntake.tenantId, intakeId: currentIntake.id, error: describeError(error) });
      if (options.rethrowTransient) throw error;
      return 'retry';
    }
  }

  if (!applied) return 'skipped';
  logger.info('integrations.meta.leads.intake.processed', {
    tenantId: currentIntake.tenantId,
    intakeId: currentIntake.id,
    formId: currentForm.formId,
    source: currentIntake.source,
    matchedExisting: applied.matchedExisting,
    matchedBy: applied.matchedBy,
    leadCreated: applied.leadCreated,
    consentRecorded: applied.consentRecorded,
  });
  emitRealtime(currentIntake.tenantId, currentIntake.id, applied);
  return 'processed';
};

/* ------------------------------------------------------------------------------------------------ lotes */

export const runWithConcurrency = async <T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await worker(item);
    }
  });
  await Promise.all(lanes);
};

export type BatchSummary = Record<ProcessIntakeOutcome | 'error', number>;

/** Processa vários recebimentos (3 por vez). Um erro em um não para os outros. */
export const processIntakes = async (intakeIds: readonly string[], { concurrency = 3 }: { concurrency?: number } = {}): Promise<BatchSummary> => {
  const summary: BatchSummary = { processed: 0, pending: 0, failed: 0, retry: 0, skipped: 0, error: 0 };
  await runWithConcurrency(intakeIds, concurrency, async (intakeId) => {
    try {
      summary[await processIntake(intakeId)] += 1;
    } catch (error) {
      summary.error += 1;
      logger.error('integrations.meta.leads.batch_item_failed', { intakeId, error: describeError(error) });
    }
  });
  return summary;
};

/** Recebimentos que esperavam o formulário ser ligado. */
export const processFormDisabledIntakes = async (tenantId: string, formId: string): Promise<BatchSummary> => {
  const intakes = await prisma.metaLeadIntake.findMany({
    where: { tenantId, formId, status: 'PENDING', errorCode: 'FORM_DISABLED' },
    orderBy: { submittedAt: 'asc' },
    select: { id: true },
    take: 5_000,
  });
  return processIntakes(intakes.map((intake) => intake.id));
};

/** Roda em segundo plano, sem segurar a requisição; erro só vai para o log. */
export const runInBackground = (label: string, task: () => Promise<unknown>): void => {
  setImmediate(() => {
    task().catch((error: unknown) => logger.error(`integrations.meta.leads.${label}.failed`, { error: describeError(error) }));
  });
};

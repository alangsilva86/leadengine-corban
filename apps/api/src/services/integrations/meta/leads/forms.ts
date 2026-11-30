import type { MetaAsset, MetaLeadForm, Prisma } from '@prisma/client';

import { prisma } from '../../../../lib/prisma';
import { getAssetLeadsToken } from '../connection';
import { fetchLeadgenForms, leadsGraphClient, parseGraphTime, type GraphLeadgenForm } from './graph';
import { describeIntakeIssue, type IssueView } from './issues';
import { parseFieldMapping, parseQuestions, suggestFieldMapping, type FieldMapping, type LeadFormQuestion } from './mapping';

/**
 * Formulários de Lead Ads de uma Página: sincronização com a Meta e serialização para o web (MetaLeadFormView).
 * A sincronização nunca mexe no que é do LeadEngine (ligado, mapeamento, fila, dono, etiquetas, consentimento).
 */

export const OWNER_STRATEGIES = ['ROUND_ROBIN', 'FIXED', 'UNASSIGNED'] as const;
export type OwnerStrategy = (typeof OWNER_STRATEGIES)[number];

export type MetaLeadFormView = {
  id: string;
  formId: string;
  pageId: string;
  assetId: string;
  name: string;
  status: string;
  locale: string | null;
  createdTime: string | null;
  leadsCount: number;
  enabled: boolean;
  questions: Array<{ key: string; label: string; type: string }>;
  fieldMapping: FieldMapping;
  queueId: string | null;
  ownerStrategy: OwnerStrategy;
  ownerId: string | null;
  tags: string[];
  recordConsent: boolean;
  stats: { received: number; lastLeadAt: string | null; failed: number };
  backfilledAt: string | null;
  issue: IssueView | null;
};

export const asOwnerStrategy = (value: string | null | undefined): OwnerStrategy =>
  OWNER_STRATEGIES.includes(value as OwnerStrategy) ? (value as OwnerStrategy) : 'ROUND_ROBIN';

const toQuestions = (raw: GraphLeadgenForm['questions']): LeadFormQuestion[] =>
  parseQuestions(
    (raw ?? []).map((question) => ({
      key: question.key,
      label: question.label,
      type: question.type,
      ...(Array.isArray(question.options) ? { options: question.options } : {}),
    }))
  );

/**
 * `created_time` da Meta não tem coluna em meta_lead_forms: fica em memória desde a última sincronização deste
 * processo (é só informativo na tela; `null` depois de um restart até a próxima sincronização).
 */
const createdTimes = new Map<string, string>();

/**
 * Sincroniza `GET /{page_id}/leadgen_forms` com `meta_lead_forms`. Formulário novo nasce desligado e com o
 * auto-mapeamento; formulário existente só tem atualizados os dados da Meta (nome, status, perguntas, contagem).
 * Erros da Graph sobem (MetaGraphError) para quem chamou decidir.
 */
export const syncLeadForms = async (asset: MetaAsset, { now = new Date() }: { now?: Date } = {}): Promise<MetaLeadForm[]> => {
  const accessToken = getAssetLeadsToken(asset);
  const remote = await fetchLeadgenForms(leadsGraphClient(), accessToken, asset.pageId);

  for (const item of remote) {
    if (!item?.id) continue;
    const questions = toQuestions(item.questions);
    const created = parseGraphTime(item.created_time ?? null);
    if (created) createdTimes.set(item.id, created.toISOString());
    const metaData = {
      name: (item.name ?? '').trim() || `Formulário ${item.id}`,
      status: item.status ?? 'ACTIVE',
      locale: item.locale ?? null,
      questions: questions as unknown as Prisma.InputJsonValue,
      leadsCount: typeof item.leads_count === 'number' ? item.leads_count : 0,
      lastSyncedAt: now,
    };
    const existing = await prisma.metaLeadForm.findUnique({ where: { formId: item.id } });
    if (existing && existing.tenantId !== asset.tenantId) {
      // Não acontece (a Página é de um tenant só); nunca mexe em formulário de outro tenant.
      continue;
    }
    if (existing) {
      const mapping = parseFieldMapping(existing.fieldMapping);
      await prisma.metaLeadForm.update({
        where: { id: existing.id },
        data: {
          ...metaData,
          assetId: asset.id,
          pageId: asset.pageId,
          ...(Object.keys(mapping).length === 0 ? { fieldMapping: suggestFieldMapping(questions) as Prisma.InputJsonValue } : {}),
        },
      });
    } else {
      await prisma.metaLeadForm.create({
        data: {
          ...metaData,
          tenantId: asset.tenantId,
          assetId: asset.id,
          pageId: asset.pageId,
          formId: item.id,
          enabled: false,
          fieldMapping: suggestFieldMapping(questions) as Prisma.InputJsonValue,
        },
      });
    }
  }

  return prisma.metaLeadForm.findMany({ where: { tenantId: asset.tenantId, assetId: asset.id }, orderBy: { createdAt: 'asc' } });
};

/** Formulário do tenant pelo id interno ou pelo id da Meta. */
export const findFormForTenant = (tenantId: string, idOrFormId: string): Promise<MetaLeadForm | null> =>
  prisma.metaLeadForm.findFirst({ where: { tenantId, OR: [{ id: idOrFormId }, { formId: idOrFormId }] } });

const formIssue = async (form: MetaLeadForm, asset: Pick<MetaAsset, 'status' | 'statusCode'> | null): Promise<IssueView | null> => {
  const latest = await prisma.metaLeadIntake.findFirst({
    where: { tenantId: form.tenantId, formId: form.formId },
    orderBy: { createdAt: 'desc' },
    select: { status: true, errorCode: true },
  });
  if (latest?.status === 'FAILED') return describeIntakeIssue(latest.errorCode ?? 'PROCESSING_ERROR');
  if (asset && asset.status !== 'ACTIVE') return describeIntakeIssue(asset.statusCode ?? 'UNKNOWN');
  return null;
};

export const serializeLeadForm = async (
  form: MetaLeadForm,
  asset: Pick<MetaAsset, 'status' | 'statusCode'> | null = null
): Promise<MetaLeadFormView> => {
  const [received, failed, issue] = await Promise.all([
    prisma.metaLeadIntake.count({ where: { tenantId: form.tenantId, formId: form.formId, status: 'PROCESSED', isTest: false } }),
    prisma.metaLeadIntake.count({ where: { tenantId: form.tenantId, formId: form.formId, status: 'FAILED' } }),
    formIssue(form, asset),
  ]);
  return {
    id: form.id,
    formId: form.formId,
    pageId: form.pageId,
    assetId: form.assetId,
    name: form.name,
    status: form.status,
    locale: form.locale ?? null,
    createdTime: createdTimes.get(form.formId) ?? null,
    leadsCount: form.leadsCount,
    enabled: form.enabled,
    questions: parseQuestions(form.questions).map(({ key, label, type }) => ({ key, label, type })),
    fieldMapping: parseFieldMapping(form.fieldMapping),
    queueId: form.queueId ?? null,
    ownerStrategy: asOwnerStrategy(form.ownerStrategy),
    ownerId: form.ownerId ?? null,
    tags: [...(form.tags ?? [])],
    recordConsent: form.recordConsent,
    stats: { received, lastLeadAt: form.lastLeadAt ? form.lastLeadAt.toISOString() : null, failed },
    backfilledAt: form.backfilledAt ? form.backfilledAt.toISOString() : null,
    issue,
  };
};

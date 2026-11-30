import type { MetaAsset, MetaLeadForm } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { getAssetLeadsToken } from '../connection';
import { MetaGraphError } from '../errors';
import { leadsGraphClient } from './graph';
import { ensureIntake, processIntake } from './intake';
import { describeIntakeIssue, type IssueView } from './issues';
import { parseFieldMapping, parseQuestions, suggestFieldMapping, type FieldMapping, type LeadFormQuestion } from './mapping';
import { asOwnerStrategy } from './forms';

/**
 * Lead de teste lido como lead real (docs/meta-channels.md § 2, item 8): criamos pela Graph
 * (`POST /{form_id}/test_leads`) e lemos com o NOSSO token — o teste da própria Meta passa mesmo com o Leads Access
 * bloqueado. Se o webhook não chegar em 20 s, lemos direto. O web acompanha as etapas por `buildTestLeadProgress`.
 *
 * Dados obviamente falsos; CPF não é enviado (um CPF "válido" inventado pode ser de alguém de verdade).
 */

export const TEST_LEAD_FALLBACK_MS = 20_000;

const FAKE_BY_TARGET: Record<string, string> = {
  'contact.fullName': 'Lead de Teste',
  'contact.firstName': 'Lead',
  'contact.lastName': 'de Teste',
  'contact.phone': '+5511900000000',
  'contact.email': 'teste@exemplo.com.br',
  'contact.city': 'São Paulo',
  'contact.state': 'SP',
};

/** `field_data` do lead de teste: só os campos com valor falso seguro (nome, telefone, e-mail, cidade, estado). */
export const buildTestFieldData = (questions: readonly LeadFormQuestion[], mapping: FieldMapping) =>
  questions
    .map((question) => ({ name: question.key, value: FAKE_BY_TARGET[mapping[question.key]?.target ?? ''] }))
    .filter((field): field is { name: string; value: string } => typeof field.value === 'string')
    .map((field) => ({ name: field.name, values: [field.value] }));

const scheduleFallback = (intakeId: string, delayMs: number) => {
  const timer = setTimeout(() => {
    void (async () => {
      const intake = await prisma.metaLeadIntake.findUnique({ where: { id: intakeId } });
      // O webhook já trouxe (ou já leu): nada a fazer.
      if (!intake || intake.status === 'PROCESSED' || intake.answers) return;
      await processIntake(intakeId);
    })().catch((error: unknown) =>
      logger.warn('integrations.meta.leads.test_lead.fallback_failed', { intakeId, error: error instanceof Error ? error.name : 'Error' })
    );
  }, delayMs);
  timer.unref?.();
};

export const createTestLead = async (
  form: MetaLeadForm,
  asset: MetaAsset,
  { fallbackMs = TEST_LEAD_FALLBACK_MS, now = new Date() }: { fallbackMs?: number; now?: Date } = {}
): Promise<{ intakeId: string | null; leadgenId: string }> => {
  const client = leadsGraphClient();
  const accessToken = getAssetLeadsToken(asset);
  const path = `${form.formId}/test_leads`;

  // A Meta aceita um lead de teste por formulário: apaga o anterior (melhor esforço).
  try {
    const previous = await client.paginate<{ id?: string }>(path, { accessToken, query: { fields: 'id' }, maxPages: 1, context: 'test_leads' });
    for (const item of previous) {
      if (item?.id) await client.request(item.id, { method: 'DELETE', accessToken, context: 'test_leads' });
    }
  } catch (error) {
    logger.info('integrations.meta.leads.test_lead.cleanup_skipped', { formId: form.formId, error: error instanceof Error ? error.name : 'Error' });
  }

  const questions = parseQuestions(form.questions);
  const stored = parseFieldMapping(form.fieldMapping);
  const fieldData = buildTestFieldData(questions, Object.keys(stored).length > 0 ? stored : suggestFieldMapping(questions));

  let created: { id?: string };
  try {
    created = await client.request<{ id?: string }>(path, {
      method: 'POST',
      accessToken,
      body: fieldData.length > 0 ? { field_data: fieldData } : {},
      context: 'test_leads',
    });
  } catch (error) {
    // Valor recusado pela Meta (pergunta com formato próprio): deixa a Meta preencher tudo com dados fictícios.
    if (!(error instanceof MetaGraphError) || error.category !== 'INVALID_PARAM' || fieldData.length === 0) throw error;
    created = await client.request<{ id?: string }>(path, { method: 'POST', accessToken, body: {}, context: 'test_leads' });
  }
  if (!created?.id) throw new MetaGraphError(502, { message: 'A Meta não devolveu o id do lead de teste.', code: 2 }, 'test_leads');

  const { intake } = await ensureIntake({
    tenantId: form.tenantId,
    leadgenId: created.id,
    formId: form.formId,
    pageId: form.pageId,
    source: 'test',
    isTest: true,
    submittedAt: now,
  });
  if (!intake.isTest) {
    await prisma.metaLeadIntake.update({ where: { id: intake.id }, data: { isTest: true } });
  }
  scheduleFallback(intake.id, fallbackMs);
  return { intakeId: intake.id, leadgenId: created.id };
};

export type TestLeadStepId = 'received' | 'read' | 'contact' | 'assigned';
export type TestLeadProgress = {
  steps: Array<{ id: TestLeadStepId; status: 'pending' | 'ok' | 'error'; label: string; detail?: string }>;
  issue: IssueView | null;
  contactId: string | null;
  leadId: string | null;
};

const READ_ERRORS = new Set(['LEADS_ACCESS_BLOCKED', 'TOKEN_INVALID', 'PASSWORD_CHANGED', 'APP_REMOVED', 'PERMISSION_MISSING', 'PAGE_ROLE_LOST', 'LEAD_UNAVAILABLE', 'ASSET_NOT_FOUND']);

export const buildTestLeadProgress = async (
  form: Pick<MetaLeadForm, 'tenantId' | 'formId' | 'ownerStrategy'>,
  leadgenId: string
): Promise<TestLeadProgress | null> => {
  const intake = await prisma.metaLeadIntake.findFirst({ where: { tenantId: form.tenantId, formId: form.formId, leadgenId } });
  if (!intake) return null;

  const issue = intake.status === 'PROCESSED' ? null : describeIntakeIssue(intake.errorCode);
  const failedAtRead = intake.status === 'FAILED' && READ_ERRORS.has(intake.errorCode ?? '');
  const failedLater = (intake.status === 'FAILED' && !failedAtRead) || intake.errorCode === 'PROCESSING_ERROR';

  const steps: TestLeadProgress['steps'] = [
    { id: 'received', status: 'ok', label: 'Lead de teste criado na Meta' },
    intake.answers
      ? { id: 'read', status: 'ok', label: 'Respostas lidas com o acesso do LeadEngine' }
      : failedAtRead
        ? { id: 'read', status: 'error', label: 'Respostas lidas com o acesso do LeadEngine', ...(issue ? { detail: issue.title } : {}) }
        : { id: 'read', status: 'pending', label: 'Respostas lidas com o acesso do LeadEngine', detail: 'Aguardando o aviso da Meta (até 20 s)' },
    intake.contactId
      ? { id: 'contact', status: 'ok', label: intake.matchedExisting ? 'Contato existente atualizado' : 'Contato criado' }
      : failedLater
        ? { id: 'contact', status: 'error', label: 'Contato criado', ...(issue ? { detail: issue.title } : {}) }
        : { id: 'contact', status: 'pending', label: 'Contato criado' },
  ];

  let assigned: TestLeadProgress['steps'][number] = { id: 'assigned', status: 'pending', label: 'Lead distribuído' };
  if (intake.leadId) {
    const lead = await prisma.lead.findFirst({ where: { id: intake.leadId, tenantId: form.tenantId }, select: { userId: true } });
    const owner = lead?.userId
      ? await prisma.user.findFirst({ where: { id: lead.userId, tenantId: form.tenantId }, select: { name: true } })
      : null;
    if (owner) assigned = { id: 'assigned', status: 'ok', label: 'Lead distribuído', detail: `Dono: ${owner.name}` };
    else if (asOwnerStrategy(form.ownerStrategy) === 'UNASSIGNED') {
      assigned = { id: 'assigned', status: 'ok', label: 'Lead distribuído', detail: 'Sem dono, como configurado' };
    } else {
      assigned = { id: 'assigned', status: 'error', label: 'Lead distribuído', detail: 'Ninguém disponível na fila ou dono inativo: o lead ficou sem dono' };
    }
  }
  steps.push(assigned);

  return { steps, issue, contactId: intake.contactId ?? null, leadId: intake.leadId ?? null };
};

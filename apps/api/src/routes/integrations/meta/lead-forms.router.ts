import type { MetaAsset, MetaLeadForm, Prisma } from '@prisma/client';
import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';
import { z } from 'zod';

import { MetaNotConfiguredError } from '../../../config/meta';
import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { asyncHandler } from '../../../middleware/error-handler';
import { requireRoles } from '../../../middleware/policies';
import { markAssetIssue } from '../../../services/integrations/meta/connection';
import { describeMetaIssue, MetaGraphError } from '../../../services/integrations/meta/errors';
import { isBackfillRunning, previewBackfill, startBackfill } from '../../../services/integrations/meta/leads/backfill';
import { findFormForTenant, OWNER_STRATEGIES, serializeLeadForm, syncLeadForms } from '../../../services/integrations/meta/leads/forms';
import { processFormDisabledIntakes, runInBackground } from '../../../services/integrations/meta/leads/intake';
import { classifyLeadsGraphError, describeIntakeIssue } from '../../../services/integrations/meta/leads/issues';
import {
  completeFieldMapping,
  isContactTarget,
  isValidTarget,
  parseFieldMapping,
  parseQuestions,
  suggestFieldMapping,
  type FieldMapping,
} from '../../../services/integrations/meta/leads/mapping';
import { loadMaskedSample } from '../../../services/integrations/meta/leads/sample';
import { buildTestLeadProgress, createTestLead } from '../../../services/integrations/meta/leads/test-lead';
import { HandledError, respondWithValidationError, type ValidationErrorDetail } from '../../../utils/http-validation';

/**
 * Lead Ads (docs/meta-channels.md § 5.2). Montado no `metaRouter` (sessão + tenant). Escrita só ADMIN; leitura ADMIN
 * e SUPERVISOR. Todo ativo/formulário é buscado com o tenant da sessão: id de outro tenant responde 404.
 *
 *   GET  /assets/:assetId/forms?refresh=1            formulários da Página (sincroniza com a Meta)
 *   GET  /forms/:formId/mapping-suggestion           auto-mapeamento + amostra mascarada
 *   PUT  /forms/:formId                              liga/desliga, mapeamento, distribuição, consentimento
 *   GET  /forms/:formId/backfill-preview             quantos leads há nos últimos 90 dias
 *   POST /forms/:formId/backfill                     importa em segundo plano
 *   POST /forms/:formId/test-lead                    cria lead de teste na Meta
 *   GET  /forms/:formId/test-lead/:leadgenId         etapas do lead de teste
 *   GET  /forms/:formId/intakes?limit=20             últimos recebimentos
 *
 * `:formId` aceita o id interno ou o id do formulário na Meta.
 */
export const metaLeadFormsRouter: Router = Router();

const canRead = requireRoles('ADMIN', 'SUPERVISOR');
const canWrite = requireRoles('ADMIN');

const IdSchema = z.string().trim().min(1).max(100);

const tenantOf = (req: Request) => req.user!.tenantId;

/* ------------------------------------------------------------------------------------------------ helpers */

/** Erros da Meta e de configuração viram resposta em português; o resto segue para o errorHandler. */
const translateError = async (error: unknown, asset: MetaAsset | null): Promise<never> => {
  if (error instanceof MetaNotConfiguredError) {
    throw new HandledError({ status: 503, code: error.code, message: error.message });
  }
  if (error instanceof MetaGraphError) {
    const decision = classifyLeadsGraphError(error);
    const issueCode = decision.kind === 'blocked' ? decision.issue : error.issue;
    if (asset && decision.kind === 'blocked') {
      await markAssetIssue(asset.id, issueCode, { detail: error.message.slice(0, 500) }).catch(() => null);
    }
    const { title, action, helpUrl } = describeMetaIssue(issueCode);
    throw new HandledError({
      status: 502,
      code: 'META_GRAPH_ERROR',
      message: title,
      details: { issue: { code: issueCode, title, action, ...(helpUrl ? { helpUrl } : {}) }, technical: error.toTechnicalDetails() },
    });
  }
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (candidate && candidate.status === 503 && typeof candidate.code === 'string') {
    // Cofre de tokens sem chave (INTEGRATION_CREDENTIALS_ENCRYPTION_KEY).
    throw new HandledError({ status: 503, code: candidate.code, message: 'A integração não está configurada nesta instalação.' });
  }
  throw error;
};

const loadPageAsset = async (tenantId: string, assetId: string): Promise<MetaAsset> => {
  const asset = await prisma.metaAsset.findFirst({ where: { id: assetId, tenantId } });
  if (!asset) throw new NotFoundError('MetaAsset', assetId);
  if (asset.kind === 'FACEBOOK_PAGE') return asset;
  // Formulários são da Página: conta do Instagram resolve para a Página vinculada.
  const page = await prisma.metaAsset.findFirst({ where: { tenantId, kind: 'FACEBOOK_PAGE', pageId: asset.pageId } });
  if (!page) throw new NotFoundError('MetaAsset', assetId);
  return page;
};

const loadForm = async (req: Request): Promise<{ form: MetaLeadForm; asset: MetaAsset | null }> => {
  const parsed = IdSchema.safeParse(req.params.formId);
  if (!parsed.success) throw new NotFoundError('MetaLeadForm', String(req.params.formId ?? ''));
  const tenantId = tenantOf(req);
  const form = await findFormForTenant(tenantId, parsed.data);
  if (!form) throw new NotFoundError('MetaLeadForm', parsed.data);
  const asset = await prisma.metaAsset.findFirst({ where: { id: form.assetId, tenantId } });
  return { form, asset };
};

const requireAsset = (asset: MetaAsset | null, form: MetaLeadForm): MetaAsset => {
  if (!asset) throw new NotFoundError('MetaAsset', form.assetId);
  return asset;
};

const validationError = (res: Response, errors: ValidationErrorDetail[], message = 'Revise a configuração do formulário.') => {
  res.locals.errorCode = 'VALIDATION_ERROR';
  res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message, details: { errors } } });
};

/* ------------------------------------------------------------------------------------------------ formulários */

metaLeadFormsRouter.get(
  '/assets/:assetId/forms',
  canRead,
  asyncHandler(async (req: Request, res: Response) => {
    const assetId = IdSchema.safeParse(req.params.assetId);
    if (!assetId.success) throw new NotFoundError('MetaAsset', String(req.params.assetId ?? ''));
    const asset = await loadPageAsset(tenantOf(req), assetId.data);
    let forms = await prisma.metaLeadForm.findMany({ where: { tenantId: asset.tenantId, assetId: asset.id }, orderBy: { createdAt: 'asc' } });
    const refresh = ['1', 'true'].includes(String(req.query.refresh ?? ''));
    if (refresh || forms.length === 0) {
      try {
        forms = await syncLeadForms(asset);
      } catch (error) {
        await translateError(error, asset);
      }
    }
    const views = await Promise.all(forms.map((form) => serializeLeadForm(form, asset)));
    res.json({ success: true, data: views });
  })
);

metaLeadFormsRouter.get(
  '/forms/:formId/mapping-suggestion',
  canRead,
  asyncHandler(async (req: Request, res: Response) => {
    const { form } = await loadForm(req);
    const questions = parseQuestions(form.questions);
    const fieldMapping = suggestFieldMapping(questions);
    const effective = completeFieldMapping(questions, parseFieldMapping(form.fieldMapping));
    const sample = await loadMaskedSample(form.tenantId, form.formId, effective);
    res.json({ success: true, data: { fieldMapping, sample } });
  })
);

const MappingEntrySchema = z.object({
  target: z.string().trim().refine((value) => isValidTarget(value), { message: 'Destino de campo inválido.' }),
  origin: z.enum(['auto', 'suggested', 'manual']).optional(),
});

const UpdateFormSchema = z
  .object({
    enabled: z.boolean().optional(),
    fieldMapping: z.record(z.string().min(1).max(200), MappingEntrySchema).optional(),
    queueId: z.string().trim().min(1).max(100).nullable().optional(),
    ownerStrategy: z.enum(OWNER_STRATEGIES).optional(),
    ownerId: z.string().trim().min(1).max(100).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    recordConsent: z.boolean().optional(),
  })
  .strict();

/**
 * Regras do PUT: perguntas do mapeamento existem no formulário; um destino `contact.*` por pergunta; para ligar,
 * telefone e nome (completo ou primeiro nome) mapeados; fila e dono do tenant; FIXED exige dono.
 */
export const validateFormUpdate = (
  form: MetaLeadForm,
  mapping: FieldMapping,
  effective: { enabled: boolean; ownerStrategy: string; ownerId: string | null }
): ValidationErrorDetail[] => {
  const errors: ValidationErrorDetail[] = [];
  const questionKeys = new Set(parseQuestions(form.questions).map((question) => question.key));
  const usedBy = new Map<string, string>();
  for (const [key, entry] of Object.entries(mapping)) {
    if (questionKeys.size > 0 && !questionKeys.has(key)) {
      errors.push({ field: `fieldMapping.${key}`, message: 'Esta pergunta não existe no formulário.' });
      continue;
    }
    if (isContactTarget(entry.target)) {
      const other = usedBy.get(entry.target);
      if (other) errors.push({ field: `fieldMapping.${key}`, message: `O destino ${entry.target} já é usado pela pergunta "${other}".` });
      else usedBy.set(entry.target, key);
    }
  }
  if (effective.enabled) {
    if (!usedBy.has('contact.phone')) {
      errors.push({ field: 'fieldMapping', message: 'Para ligar o formulário, escolha a pergunta do telefone.' });
    }
    if (!usedBy.has('contact.fullName') && !usedBy.has('contact.firstName')) {
      errors.push({ field: 'fieldMapping', message: 'Para ligar o formulário, escolha a pergunta do nome.' });
    }
  }
  if (effective.ownerStrategy === 'FIXED' && !effective.ownerId) {
    errors.push({ field: 'ownerId', message: 'Escolha o dono dos leads deste formulário.' });
  }
  return errors;
};

metaLeadFormsRouter.put(
  '/forms/:formId',
  canWrite,
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = UpdateFormSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      respondWithValidationError(res, parsed.error.issues);
      return;
    }
    const { form, asset } = await loadForm(req);
    const tenantId = form.tenantId;
    const input = parsed.data;

    const mapping: FieldMapping = input.fieldMapping
      ? Object.fromEntries(
          Object.entries(input.fieldMapping).map(([key, entry]) => [key, { target: entry.target as FieldMapping[string]['target'], origin: entry.origin ?? 'manual' }])
        )
      : parseFieldMapping(form.fieldMapping);
    const effective = {
      enabled: input.enabled ?? form.enabled,
      ownerStrategy: input.ownerStrategy ?? form.ownerStrategy,
      ownerId: input.ownerId !== undefined ? input.ownerId : form.ownerId,
    };
    const errors = validateFormUpdate(form, mapping, effective);

    if (input.queueId) {
      const queue = await prisma.queue.findFirst({ where: { id: input.queueId, tenantId }, select: { id: true } });
      if (!queue) errors.push({ field: 'queueId', message: 'Fila não encontrada.' });
    }
    if (input.ownerId) {
      const owner = await prisma.user.findFirst({ where: { id: input.ownerId, tenantId, isActive: true }, select: { id: true } });
      if (!owner) errors.push({ field: 'ownerId', message: 'Usuário não encontrado ou inativo.' });
    }
    if (errors.length > 0) {
      validationError(res, errors);
      return;
    }

    const data: Prisma.MetaLeadFormUpdateInput = {
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.fieldMapping ? { fieldMapping: mapping as unknown as Prisma.InputJsonValue } : {}),
      ...(input.queueId !== undefined ? { queueId: input.queueId } : {}),
      ...(input.ownerStrategy !== undefined ? { ownerStrategy: input.ownerStrategy } : {}),
      ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
      ...(input.tags !== undefined ? { tags: [...new Set(input.tags)] } : {}),
      ...(input.recordConsent !== undefined ? { recordConsent: input.recordConsent } : {}),
    };
    const updated = await prisma.metaLeadForm.update({ where: { id: form.id }, data });

    if (!form.enabled && updated.enabled) {
      // Ligado agora: os leads guardados enquanto estava desligado entram (em segundo plano).
      runInBackground('enable', () => processFormDisabledIntakes(tenantId, updated.formId));
    }
    logger.info('integrations.meta.leads.form.updated', {
      tenantId,
      formId: updated.formId,
      userId: req.user!.id,
      enabled: updated.enabled,
      fields: Object.keys(input),
    });
    res.json({ success: true, data: await serializeLeadForm(updated, asset) });
  })
);

/* ------------------------------------------------------------------------------------------------ importação */

metaLeadFormsRouter.get(
  '/forms/:formId/backfill-preview',
  canRead,
  asyncHandler(async (req: Request, res: Response) => {
    const { form, asset } = await loadForm(req);
    const page = requireAsset(asset, form);
    try {
      res.json({ success: true, data: await previewBackfill(form, page) });
    } catch (error) {
      await translateError(error, page);
    }
  })
);

metaLeadFormsRouter.post(
  '/forms/:formId/backfill',
  canWrite,
  asyncHandler(async (req: Request, res: Response) => {
    const { form, asset } = await loadForm(req);
    const page = requireAsset(asset, form);
    if (isBackfillRunning(form.formId)) {
      throw new HandledError({ status: 409, code: 'BACKFILL_RUNNING', message: 'A importação deste formulário já está em andamento.' });
    }
    let available = 0;
    try {
      available = (await previewBackfill(form, page)).available;
    } catch (error) {
      await translateError(error, page);
    }
    startBackfill(form, page);
    logger.info('integrations.meta.leads.backfill.started', { tenantId: form.tenantId, formId: form.formId, userId: req.user!.id, available });
    res.status(202).json({ success: true, data: { jobStarted: true, available } });
  })
);

/* ------------------------------------------------------------------------------------------------ lead de teste */

metaLeadFormsRouter.post(
  '/forms/:formId/test-lead',
  canWrite,
  asyncHandler(async (req: Request, res: Response) => {
    const { form, asset } = await loadForm(req);
    const page = requireAsset(asset, form);
    try {
      const result = await createTestLead(form, page);
      res.status(201).json({ success: true, data: result });
    } catch (error) {
      await translateError(error, page);
    }
  })
);

metaLeadFormsRouter.get(
  '/forms/:formId/test-lead/:leadgenId',
  canRead,
  asyncHandler(async (req: Request, res: Response) => {
    const { form } = await loadForm(req);
    const leadgenId = IdSchema.safeParse(req.params.leadgenId);
    if (!leadgenId.success) throw new NotFoundError('MetaLeadIntake', String(req.params.leadgenId ?? ''));
    const progress = await buildTestLeadProgress(form, leadgenId.data);
    if (!progress) throw new NotFoundError('MetaLeadIntake', leadgenId.data);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: progress });
  })
);

/* ------------------------------------------------------------------------------------------------ recebimentos */

const IntakesQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });

metaLeadFormsRouter.get(
  '/forms/:formId/intakes',
  canRead,
  asyncHandler(async (req: Request, res: Response) => {
    const query = IntakesQuerySchema.safeParse(req.query ?? {});
    if (!query.success) {
      respondWithValidationError(res, query.error.issues);
      return;
    }
    const { form } = await loadForm(req);
    const intakes = await prisma.metaLeadIntake.findMany({
      where: { tenantId: form.tenantId, formId: form.formId },
      orderBy: { submittedAt: 'desc' },
      take: query.data.limit,
    });
    res.json({
      success: true,
      data: intakes.map((intake) => ({
        id: intake.id,
        leadgenId: intake.leadgenId,
        submittedAt: intake.submittedAt ? intake.submittedAt.toISOString() : null,
        status: intake.status,
        source: intake.source,
        isTest: intake.isTest,
        matchedExisting: intake.matchedExisting,
        contactId: intake.contactId ?? null,
        leadId: intake.leadId ?? null,
        errorCode: intake.errorCode ?? null,
        issue: intake.status === 'PROCESSED' ? null : describeIntakeIssue(intake.errorCode),
      })),
    });
  })
);

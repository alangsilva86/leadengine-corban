import express, { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';
import { z } from 'zod';

import { asyncHandler } from '../middleware/error-handler';
import { requireTenant } from '../middleware/auth';
import { requireRoles } from '../middleware/policies';
import { prisma } from '../lib/prisma';
import { respondWithValidationError } from '../utils/http-validation';
import { checkFirstMessageContent, renderFirstMessageTemplate } from '../services/outreach/content';
import { findActiveConsent, revokeConsentsForPhone } from '../services/outreach/consent';
import { buildHealthView, loadInstanceSnapshot } from '../services/outreach/health';
import { parseInstanceOutreachState } from '../services/outreach/instance-state';
import {
  DEFAULT_OUTREACH_SETTINGS,
  loadOutreachSettings,
  mergeOutreachSettings,
  OutreachSettingsUpdateSchema,
  saveOutreachSettings,
} from '../services/outreach/settings';
import { fingerprintPhone } from '../services/outreach/phone-hash';
import {
  addSuppression,
  findActiveSuppressionsByHash,
  IMPORTABLE_SUPPRESSION_REASONS,
  importSuppressions,
  parseSuppressionImportBody,
  recordSuppressionRemoval,
  REMOVABLE_SUPPRESSION_REASONS,
  serializeSuppression,
  SUPPRESSION_REASONS,
} from '../services/outreach/suppression';

/**
 * /api/outreach — configurações, saúde do número, lista de supressão e prévia da primeira mensagem.
 * Montado com authMiddleware; todas as rotas exigem tenant. ADMIN para salvar configurações e importar listas.
 */
const router: Router = Router();
router.use(requireTenant);

const parse = <T>(schema: z.ZodType<T>, value: unknown, res: Response): T | null => {
  const result = schema.safeParse(value);
  if (!result.success) {
    respondWithValidationError(res, result.error.issues);
    return null;
  }
  return result.data;
};

const tenantOf = (req: Request): string => req.user!.tenantId;

/* ------------------------------------------------------------------ Configurações */

router.get(
  '/settings',
  asyncHandler(async (req: Request, res: Response) => {
    const settings = await loadOutreachSettings(tenantOf(req));
    res.json({ success: true, data: settings, meta: { defaults: DEFAULT_OUTREACH_SETTINGS } });
  })
);

router.put(
  '/settings',
  requireRoles('ADMIN'),
  asyncHandler(async (req: Request, res: Response) => {
    const update = parse(OutreachSettingsUpdateSchema, req.body, res);
    if (!update) return;
    const tenantId = tenantOf(req);
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    if (!tenant) throw new NotFoundError('Tenant', tenantId);
    // Lança OUTREACH_IDENTITY_REQUIRED (400) ao ativar sem nome, CNPJ e banco parceiro.
    const { stored, effective } = mergeOutreachSettings(tenant.settings, update);
    await saveOutreachSettings(tenantId, stored);
    res.json({ success: true, data: effective, meta: { defaults: DEFAULT_OUTREACH_SETTINGS } });
  })
);

/* ------------------------------------------------------------------ Saúde do número */

router.get(
  '/instances/:instanceId/health',
  asyncHandler(async (req: Request, res: Response) => {
    const tenantId = tenantOf(req);
    const instanceId = String(req.params.instanceId ?? '');
    const instance = await prisma.whatsAppInstance.findFirst({
      where: { id: instanceId, tenantId },
      select: { id: true, metadata: true },
    });
    if (!instance) throw new NotFoundError('WhatsAppInstance', instanceId);
    const settings = await loadOutreachSettings(tenantId);
    const now = new Date();
    const snapshot = await loadInstanceSnapshot({
      tenantId,
      instanceId,
      state: parseInstanceOutreachState(instance.metadata),
      settings,
      now,
    });
    res.json({ success: true, data: { ...buildHealthView(instanceId, snapshot, settings, now), outreachEnabled: settings.enabled } });
  })
);

/* ------------------------------------------------------------------ Lista de supressão */

const SuppressionCheckQuerySchema = z.object({
  phone: z.string().trim().min(1).max(40).optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
});

router.get(
  '/suppressions',
  asyncHandler(async (req: Request, res: Response) => {
    const query = parse(SuppressionCheckQuerySchema, req.query, res);
    if (!query) return;
    const tenantId = tenantOf(req);

    if (query.phone) {
      const fingerprint = fingerprintPhone(query.phone);
      if (!fingerprint) {
        res.status(400).json({ success: false, error: { code: 'INVALID_PHONE', message: 'Telefone inválido.', details: {} } });
        return;
      }
      const entries = await findActiveSuppressionsByHash(tenantId, fingerprint.hash, new Date());
      res.json({
        success: true,
        data: { suppressed: entries.length > 0, phoneLast4: fingerprint.last4, entries: entries.map(serializeSuppression) },
      });
      return;
    }

    // Listagem completa: só ADMIN/SUPERVISOR.
    if (req.user!.role === 'AGENT') {
      res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Informe ?phone= para consultar um número.' } });
      return;
    }
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const [items, total] = await Promise.all([
      prisma.suppressionEntry.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.suppressionEntry.count({ where: { tenantId } }),
    ]);
    res.json({ success: true, data: { items: items.map(serializeSuppression), total, page, limit } });
  })
);

const AddSuppressionSchema = z
  .object({
    phone: z.string().trim().min(1).max(40),
    reason: z.enum(SUPPRESSION_REASONS),
    source: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

router.post(
  '/suppressions',
  asyncHandler(async (req: Request, res: Response) => {
    const body = parse(AddSuppressionSchema, req.body, res);
    if (!body) return;
    const result = await addSuppression({
      tenantId: tenantOf(req),
      phone: body.phone,
      reason: body.reason,
      source: body.source ?? `manual:${req.user!.id}`,
      createdById: req.user!.id,
    });
    if (!result) {
      res.status(400).json({ success: false, error: { code: 'INVALID_PHONE', message: 'Telefone inválido.', details: {} } });
      return;
    }
    // Opt-out informado pelo operador (ex.: pedido por telefone) também revoga os consentimentos do número.
    const consentsRevoked =
      body.reason === 'OPT_OUT' ? await revokeConsentsForPhone(tenantOf(req), body.phone, new Date()) : 0;
    res.status(result.created ? 201 : 200).json({
      success: true,
      data: { ...serializeSuppression(result.entry), created: result.created, consentsRevoked },
    });
  })
);

const ImportOptionsSchema = z.object({
  reason: z.enum(IMPORTABLE_SUPPRESSION_REASONS),
  source: z.string().trim().min(1, 'Informe a origem da lista (ex.: naomeperturbe.com.br 2026-11).').max(500),
});

const MAX_IMPORT_PHONES = 100_000;

router.post(
  '/suppressions/import',
  requireRoles('ADMIN'),
  express.text({ type: ['text/csv', 'text/plain'], limit: '10mb' }),
  asyncHandler(async (req: Request, res: Response) => {
    const isText = typeof req.body === 'string';
    const optionsSource = isText
      ? req.query
      : { ...(req.query ?? {}), ...((req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as object) };
    const options = parse(
      ImportOptionsSchema,
      { reason: (optionsSource as Record<string, unknown>).reason, source: (optionsSource as Record<string, unknown>).source },
      res
    );
    if (!options) return;
    const phones = parseSuppressionImportBody(req.body);
    if (!phones) {
      respondWithValidationError(res, [
        { code: 'custom', path: ['phones'], message: 'Envie text/csv (um telefone por linha) ou JSON com a lista de telefones.', input: req.body } as never,
      ]);
      return;
    }
    if (phones.length > MAX_IMPORT_PHONES) {
      res.status(413).json({
        success: false,
        error: { code: 'PAYLOAD_TOO_LARGE', message: `Envie no máximo ${MAX_IMPORT_PHONES} telefones por lote.`, details: { max: MAX_IMPORT_PHONES } },
      });
      return;
    }
    const result = await importSuppressions({
      tenantId: tenantOf(req),
      phones,
      reason: options.reason,
      source: options.source,
      createdById: req.user!.id,
    });
    res.json({ success: true, data: result });
  })
);

router.delete(
  '/suppressions/:id',
  requireRoles('ADMIN', 'SUPERVISOR'),
  asyncHandler(async (req: Request, res: Response) => {
    const tenantId = tenantOf(req);
    const id = String(req.params.id ?? '');
    const entry = await prisma.suppressionEntry.findFirst({ where: { id, tenantId } });
    if (!entry) throw new NotFoundError('SuppressionEntry', id);
    if (!REMOVABLE_SUPPRESSION_REASONS.has(entry.reason)) {
      res.status(409).json({
        success: false,
        error: {
          code: 'SUPPRESSION_NOT_REMOVABLE',
          message:
            entry.reason === 'OPT_OUT'
              ? 'Opt-out só sai da lista com um novo consentimento explícito do contato.'
              : 'Entradas de listas externas (Não Me Perturbe, estadual) e reclamações não podem ser removidas.',
          details: { reason: entry.reason },
        },
      });
      return;
    }
    await prisma.suppressionEntry.delete({ where: { id: entry.id } });
    await recordSuppressionRemoval({ tenantId, entry, removedById: req.user!.id, cause: 'MANUAL_DELETE' });
    res.json({ success: true, data: { id: entry.id, removed: true } });
  })
);

/* ------------------------------------------------------------------ Prévia da primeira mensagem */

const PreviewQuerySchema = z.object({
  contactId: z.string().trim().min(1),
  instanceId: z.string().trim().min(1).optional(),
  motivo: z.string().trim().max(300).optional(),
});

router.get(
  '/first-message-preview',
  asyncHandler(async (req: Request, res: Response) => {
    const query = parse(PreviewQuerySchema, req.query, res);
    if (!query) return;
    const tenantId = tenantOf(req);
    const contact = await prisma.contact.findFirst({
      where: { id: query.contactId, tenantId },
      select: { id: true, firstName: true, fullName: true, displayName: true },
    });
    if (!contact) throw new NotFoundError('Contact', query.contactId);
    if (query.instanceId) {
      const instance = await prisma.whatsAppInstance.findFirst({ where: { id: query.instanceId, tenantId }, select: { id: true } });
      if (!instance) throw new NotFoundError('WhatsAppInstance', query.instanceId);
    }
    const [settings, consent] = await Promise.all([loadOutreachSettings(tenantId), findActiveConsent(tenantId, contact.id)]);
    const name = contact.firstName ?? (contact.displayName ?? contact.fullName ?? '').split(/\s+/)[0] ?? '';
    const looksLikePhone = /^\+?\d[\d\s-]{6,}$/.test(name);
    const rendered = renderFirstMessageTemplate(settings.firstMessageTemplate, {
      nome: looksLikePhone ? '' : name,
      agente: req.user!.name,
      empresa: settings.identity.companyName,
      cnpj: settings.identity.cnpj,
      banco: settings.identity.partnerBank,
      motivo: query.motivo ?? null,
      origem: consent?.source ?? null,
    });
    const compliance = checkFirstMessageContent({
      content: { text: rendered.text, hasMedia: false },
      companyName: settings.identity.companyName,
    });
    res.json({
      success: true,
      data: {
        text: rendered.text,
        template: settings.firstMessageTemplate,
        unresolved: rendered.unresolved,
        companyName: settings.identity.companyName,
        compliance: { compliant: compliance.compliant && rendered.unresolved.length === 0, missing: compliance.missing, unresolved: rendered.unresolved },
        outreachEnabled: settings.enabled,
        consent: consent ? { id: consent.id, source: consent.source, sourceType: consent.sourceType } : null,
      },
    });
  })
);

export { router as outreachRouter };

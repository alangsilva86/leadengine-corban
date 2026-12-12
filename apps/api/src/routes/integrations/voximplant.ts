import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';
import { requireTenant } from '../../middleware/auth';
import { asyncHandler } from '../../middleware/error-handler';
import { requireRoles } from '../../middleware/policies';
import { sealIntegrationSecret } from '../../services/integrations/margens/secret-box';
import {
  campaignAction, campaignFamily, credentialsSchema, voxError, VoximplantClient,
} from '../../services/integrations/voximplant/client';
import { clientForConnection, connectionAad as aad } from '../../services/integrations/voximplant/connection';
import { audienceSample, audienceSourceSchema, resolveAudience } from '../../services/integrations/voximplant/audience';
import { campaignDraftSchema, createVoxCampaign } from '../../services/integrations/voximplant/campaign-create';
import { applyScenarioChanges, scenarioSteps } from '../../services/integrations/voximplant/scenario';
import { applySuggestions, reviewScenario } from '../../services/integrations/voximplant/scenario-review';
import { loadOutreachSettings } from '../../services/outreach/settings';
import { brazilianVoices, ELEVENLABS_DEFAULTS, MODELS, voiceSchema } from '../../services/integrations/voximplant/voices';
import { voximplantStats } from '../../services/integrations/voximplant/stats';
import { syncVoximplantTenant } from '../../services/integrations/voximplant/sync';
import { buildValidationError } from '../../utils/http-validation';

const revisionSchema = z.uuid();
const positiveId = z.coerce.number().int().positive();
const campaignsQuery = z.object({
  revision: revisionSchema,
  family: campaignFamily.default('dialer'),
  page: positiveId.max(10_000).default(1),
  title: z.string().trim().max(150).optional(),
});
const actionParams = z.object({ family: campaignFamily, id: positiveId });
const actionBody = z.object({ revision: revisionSchema, action: campaignAction, expectedStatus: z.string().min(1).max(50) });
const callsQuery = z.object({
  revision: revisionSchema,
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  family: campaignFamily.optional(),
  campaignId: positiveId.optional(),
  cursor: z.string().min(1).max(2048).optional(),
}).refine(({ from, to }) => {
  const span = Date.parse(to) - Date.parse(from);
  return span >= 0 && span <= 32 * 86_400_000;
}, { message: 'Escolha um período de até 31 dias.' })
  .refine(({ family, campaignId }) => Boolean(family) === Boolean(campaignId));

const statsQuery = z.object({
  revision: revisionSchema,
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  family: campaignFamily.optional(),
  campaignId: positiveId.optional(),
}).refine(({ from, to }) => {
  const span = Date.parse(to) - Date.parse(from);
  return span > 0 && span <= 93 * 86_400_000;
}, { message: 'Escolha um período de até 92 dias.' })
  .refine(({ family, campaignId }) => Boolean(family) === Boolean(campaignId));

const metadata = {
  apiHost: true, accountName: true, currency: true, revision: true, updatedAt: true,
  callsSyncedThrough: true, callsSyncedAt: true, callsSyncError: true, callsSyncLeaseUntil: true,
} as const;

/** Sincroniza em segundo plano; o resultado aparece no estado da conexão. */
const syncInBackground = (tenantId: string) => {
  void syncVoximplantTenant(tenantId);
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw buildValidationError(parsed.error.issues);
  return parsed.data;
}

async function clientFor(db: Pick<Prisma.TransactionClient, 'voximplantConnection'>, tenantId: string, revision: string) {
  const connection = await db.voximplantConnection.findUnique({ where: { tenantId } });
  if (!connection) throw voxError(409, 'NOT_CONNECTED', 'Conecte a conta da Voximplant Kit para continuar.');
  if (connection.revision !== revision) {
    throw voxError(409, 'CONNECTION_CHANGED', 'A conexão com a Vox foi atualizada. Recarregue a página.');
  }
  return clientForConnection(connection);
}

function withConnectionLock<T>(tenantId: string, run: (tx: Prisma.TransactionClient) => Promise<T>, timeout = 20_000) {
  const lockKey = `voximplant:${tenantId}`;
  return prisma.$transaction(async (tx) => {
    const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS acquired
    `;
    if (!lock?.acquired) throw voxError(409, 'BUSY', 'Aguarde a operação em andamento e atualize a página.');
    return run(tx);
  }, { timeout });
}

export const voximplantRouter: Router = Router();
voximplantRouter.use(requireTenant, requireRoles('ADMIN', 'SUPERVISOR'), (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

voximplantRouter.get('/connection', asyncHandler(async (req: Request, res: Response) => {
  const connection = await prisma.voximplantConnection.findUnique({
    where: { tenantId: req.user!.tenantId }, select: metadata,
  });
  res.json({ connection });
}));

voximplantRouter.put('/connection', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const credentials = parse(credentialsSchema, req.body);
  const { id: actorId, tenantId } = req.user!;
  const identity = { tenantId, apiHost: credentials.apiHost, accountName: credentials.accountName };

  let tokenCiphertext: string;
  try {
    tokenCiphertext = sealIntegrationSecret(credentials.token, aad(identity));
  } catch {
    throw voxError(503, 'SECRET_UNAVAILABLE', 'O armazenamento seguro de credenciais está indisponível.');
  }
  const connection = await withConnectionLock(tenantId, async (tx) => {
    const { currency } = await new VoximplantClient(credentials).getAccount();
    const previous = await tx.voximplantConnection.findUnique({
      where: { tenantId }, select: { apiHost: true, accountName: true },
    });
    const accountChanged = Boolean(previous)
      && (previous!.apiHost !== identity.apiHost || previous!.accountName !== identity.accountName);
    const values = {
      apiHost: identity.apiHost, accountName: identity.accountName, currency, tokenCiphertext, revision: randomUUID(),
      callsSyncError: null,
      ...(accountChanged ? { callsSyncedThrough: null, callsSyncedAt: null } : {}),
    };
    // A troca de revisão vem antes da limpeza: o UPDATE espera a página que a sincronização estiver gravando (FOR SHARE)
    // e a rodada antiga para ao ver a revisão nova, então nada da conta antiga é gravado depois da limpeza.
    const saved = await tx.voximplantConnection.upsert({
      where: { tenantId }, create: { tenantId, ...values }, update: values, select: metadata,
    });
    if (accountChanged) {
      await tx.voximplantCall.deleteMany({ where: { tenantId } });
      await tx.voximplantCampaign.deleteMany({ where: { tenantId } });
    }
    return saved;
  });
  logger.info('integrations.voximplant.connection.updated', { tenantId, actorId });
  syncInBackground(tenantId);
  res.json({ connection });
}));

voximplantRouter.get('/account', asyncHandler(async (req: Request, res: Response) => {
  const { revision } = parse(z.object({ revision: revisionSchema }), req.query);
  const client = await clientFor(prisma, req.user!.tenantId, revision);
  res.json(await client.getAccount());
}));

voximplantRouter.get('/stats', asyncHandler(async (req: Request, res: Response) => {
  const { revision, from, to, family, campaignId } = parse(statsQuery, req.query);
  const { tenantId } = req.user!;
  const connection = await prisma.voximplantConnection.findUnique({ where: { tenantId }, select: { revision: true } });
  if (!connection) throw voxError(409, 'NOT_CONNECTED', 'Conecte a conta da Voximplant Kit para continuar.');
  if (connection.revision !== revision) {
    throw voxError(409, 'CONNECTION_CHANGED', 'A conexão com a Vox foi atualizada. Recarregue a página.');
  }
  res.json(await voximplantStats({
    tenantId, from: new Date(from), to: new Date(to),
    ...(family && campaignId ? { campaign: { family, id: campaignId } } : {}),
  }));
}));

voximplantRouter.post('/sync', asyncHandler(async (req: Request, res: Response) => {
  const { tenantId } = req.user!;
  const connection = await prisma.voximplantConnection.findUnique({
    where: { tenantId }, select: { callsSyncLeaseUntil: true },
  });
  if (!connection) throw voxError(409, 'NOT_CONNECTED', 'Conecte a conta da Voximplant Kit para continuar.');
  const running = Boolean(connection.callsSyncLeaseUntil && connection.callsSyncLeaseUntil > new Date());
  if (!running) syncInBackground(tenantId);
  res.status(202).json({ running: true });
}));

voximplantRouter.get('/campaigns', asyncHandler(async (req: Request, res: Response) => {
  const { revision, ...query } = parse(campaignsQuery, req.query);
  const client = await clientFor(prisma, req.user!.tenantId, revision);
  res.json(await client.campaigns(query));
}));

voximplantRouter.post('/campaigns/:family/:id/action', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { family, id } = parse(actionParams, req.params);
  const { revision, action, expectedStatus } = parse(actionBody, req.body);
  const { id: actorId, tenantId } = req.user!;
  const result = await withConnectionLock(tenantId, async (tx) => {
    const client = await clientFor(tx, tenantId, revision);
    return client.changeCampaign(family, id, action, expectedStatus);
  });
  logger.info('integrations.voximplant.campaign.updated', {
    tenantId, actorId, campaignId: id, family, action, status: result.status,
  });
  res.json(result);
}));

voximplantRouter.get('/calls', asyncHandler(async (req: Request, res: Response) => {
  const { revision, ...query } = parse(callsQuery, req.query);
  const client = await clientFor(prisma, req.user!.tenantId, revision);
  res.json(await client.calls(query));
}));

/* ------------------------------------------------------------------ Criar campanha e editar roteiros (docs/voximplant.md) */

const revisionBody = z.object({ revision: revisionSchema });
const scenarioParams = z.object({ id: positiveId });
const scenarioChange = z.object({ stepId: z.string().min(1).max(100), field: z.string().min(1).max(150), value: z.unknown() });
const draftBody = z.object({
  revision: revisionSchema, draftVersionId: positiveId, changes: z.array(scenarioChange).max(200).default([]), voice: voiceSchema.optional(),
}).refine((body) => body.changes.length > 0 || body.voice, 'Nada para salvar.');
const publishBody = z.object({ revision: revisionSchema, draftVersionId: positiveId, force: z.boolean().optional() });
const duplicateBody = z.object({ revision: revisionSchema, title: z.string().trim().min(3).max(150) });
const previewBody = z.object({ revision: revisionSchema, source: audienceSourceSchema });

async function scenarioView(client: VoximplantClient, tenantId: string, id: number) {
  const [draft, inUse, publishedAt, outreach] = await Promise.all([
    client.scenarioDraft(id), client.scenarioInUse(id), client.scenarioPublishedAt(id), loadOutreachSettings(tenantId),
  ]);
  return {
    id,
    title: draft.title ?? `Roteiro #${id}`,
    draftVersionId: draft.draftVersionId,
    hasUnpublishedChanges: draft.hasUnpublishedChanges,
    inUse,
    publishedAt,
    ...scenarioSteps(draft.json),
    // Diagnóstico do rascunho: o que faz a URA perder contato, linha ou mensagem (com as regras de envio deste tenant).
    issues: reviewScenario(draft.json, reviewContext(outreach)),
  };
}

const reviewContext = (outreach: Awaited<ReturnType<typeof loadOutreachSettings>>) => ({
  companyName: outreach.identity.companyName,
  pacingSeconds: outreach.limits.pacingSeconds,
  dailyCap: outreach.limits.tenantDailyCap,
});

const scenarioChanged = () => voxError(409, 'SCENARIO_CHANGED', 'O roteiro foi alterado em outro lugar. Recarregue para ver a versão atual.');

voximplantRouter.get('/resources', asyncHandler(async (req: Request, res: Response) => {
  const { revision } = parse(revisionBody, req.query);
  const client = await clientFor(prisma, req.user!.tenantId, revision);
  const [account, phoneNumbers, list] = await Promise.all([client.getAccount(), client.phoneNumbers(), client.scenarios()]);
  // A busca da Vox não diz se o roteiro está em uso; pergunta de 5 em 5. Se a consulta falhar, fica null (desconhecido).
  const scenarios = [];
  for (let start = 0; start < list.length; start += 5) {
    const batch = list.slice(start, start + 5);
    const inUse = await Promise.all(batch.map((scenario) => client.scenarioInUse(scenario.id).catch(() => null)));
    scenarios.push(...batch.map((scenario, index) => ({ ...scenario, inUse: inUse[index] ?? null })));
  }
  res.json({ lines: account.lines, phoneNumbers, scenarios });
}));

voximplantRouter.get('/voices', asyncHandler(async (req: Request, res: Response) => {
  const { revision } = parse(revisionBody, req.query);
  const client = await clientFor(prisma, req.user!.tenantId, revision);
  res.json({ voices: brazilianVoices(await client.ttsVoices()), models: MODELS, defaults: ELEVENLABS_DEFAULTS });
}));

voximplantRouter.get('/scenarios/:id', asyncHandler(async (req: Request, res: Response) => {
  const { id } = parse(scenarioParams, req.params);
  const { revision } = parse(revisionBody, req.query);
  const { tenantId } = req.user!;
  const client = await clientFor(prisma, tenantId, revision);
  res.json(await scenarioView(client, tenantId, id));
}));

voximplantRouter.put('/scenarios/:id/draft', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { id } = parse(scenarioParams, req.params);
  const { revision, draftVersionId, changes, voice } = parse(draftBody, req.body);
  const { id: actorId, tenantId } = req.user!;
  const view = await withConnectionLock(tenantId, async (tx) => {
    const client = await clientFor(tx, tenantId, revision);
    const [draft, catalog] = await Promise.all([client.scenarioDraft(id), voice ? client.ttsVoices() : null]);
    if (draft.draftVersionId !== draftVersionId) throw scenarioChanged();
    const json = applyScenarioChanges(draft.json, changes, voice ? { settings: voice, voices: brazilianVoices(catalog) } : undefined);
    await client.saveScenarioDraft(id, draftVersionId, json);
    return scenarioView(client, tenantId, id);
  });
  logger.info('integrations.voximplant.scenario.draft_saved', {
    tenantId, actorId, scenarioId: id, fields: changes.map((change) => change.field),
    ...(voice ? { voice: { provider: voice.provider, voice: voice.voice, model: voice.model ?? null } } : {}),
  });
  res.json(view);
}));

// Aplica no rascunho todas as sugestões do diagnóstico de uma vez. Não publica: o administrador confere e publica.
voximplantRouter.post('/scenarios/:id/suggestions', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { id } = parse(scenarioParams, req.params);
  const { revision, draftVersionId } = parse(publishBody, req.body);
  const { id: actorId, tenantId } = req.user!;
  const result = await withConnectionLock(tenantId, async (tx) => {
    const client = await clientFor(tx, tenantId, revision);
    const [draft, outreach] = await Promise.all([client.scenarioDraft(id), loadOutreachSettings(tenantId)]);
    if (draft.draftVersionId !== draftVersionId) throw scenarioChanged();
    const { json, applied } = applySuggestions(draft.json, reviewContext(outreach));
    if (!applied.length) throw voxError(409, 'NO_SUGGESTIONS', 'Não há sugestão para aplicar neste roteiro.');
    await client.saveScenarioDraft(id, draftVersionId, json);
    return { view: await scenarioView(client, tenantId, id), applied };
  });
  logger.info('integrations.voximplant.scenario.suggestions_applied', {
    tenantId, actorId, scenarioId: id, codes: result.applied.map((issue) => issue.code),
  });
  res.json({ ...result.view, appliedSuggestions: result.applied.map((issue) => issue.fix?.label ?? issue.title) });
}));

voximplantRouter.post('/scenarios/:id/publish', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { id } = parse(scenarioParams, req.params);
  const { revision, draftVersionId, force } = parse(publishBody, req.body);
  const { id: actorId, tenantId } = req.user!;
  const view = await withConnectionLock(tenantId, async (tx) => {
    const client = await clientFor(tx, tenantId, revision);
    const draft = await client.scenarioDraft(id);
    if (draft.draftVersionId !== draftVersionId) throw scenarioChanged();
    await client.publishScenario(id, draftVersionId, force === true);
    return scenarioView(client, tenantId, id);
  });
  logger.info('integrations.voximplant.scenario.published', { tenantId, actorId, scenarioId: id, inUse: view.inUse, forced: force === true });
  res.json(view);
}));

// Descarta o rascunho e recomeça da versão publicada na Vox (saída para o conflito VOX_SCENARIO_PUBLIC_CHANGED).
voximplantRouter.post('/scenarios/:id/revert', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { id } = parse(scenarioParams, req.params);
  const { revision, draftVersionId } = parse(publishBody, req.body);
  const { id: actorId, tenantId } = req.user!;
  const view = await withConnectionLock(tenantId, async (tx) => {
    const client = await clientFor(tx, tenantId, revision);
    const draft = await client.scenarioDraft(id);
    if (draft.draftVersionId !== draftVersionId) throw scenarioChanged();
    await client.revertScenarioDraft(draftVersionId);
    return scenarioView(client, tenantId, id);
  });
  logger.info('integrations.voximplant.scenario.draft_reverted', { tenantId, actorId, scenarioId: id });
  res.json(view);
}));

voximplantRouter.post('/scenarios/:id/duplicate', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { id } = parse(scenarioParams, req.params);
  const { revision, title } = parse(duplicateBody, req.body);
  const { id: actorId, tenantId } = req.user!;
  const client = await clientFor(prisma, tenantId, revision);
  const copy = await client.copyScenario(id, title);
  logger.info('integrations.voximplant.scenario.duplicated', { tenantId, actorId, scenarioId: id, copyId: copy.id });
  res.status(201).json(copy);
}));

voximplantRouter.post('/audience/preview', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const { revision, source } = parse(previewBody, req.body);
  const { tenantId } = req.user!;
  const connection = await prisma.voximplantConnection.findUnique({ where: { tenantId }, select: { revision: true } });
  if (!connection) throw voxError(409, 'NOT_CONNECTED', 'Conecte a conta da Voximplant Kit para continuar.');
  if (connection.revision !== revision) {
    throw voxError(409, 'CONNECTION_CHANGED', 'A conexão com a Vox foi atualizada. Recarregue a página.');
  }
  const audience = await resolveAudience(tenantId, source);
  res.json({ counts: audience.counts, variables: audience.variables, sample: audienceSample(audience) });
}));

voximplantRouter.post('/campaigns', requireRoles('ADMIN'), asyncHandler(async (req: Request, res: Response) => {
  const draft = parse(campaignDraftSchema, req.body);
  const { id: actorId, tenantId } = req.user!;
  const result = await withConnectionLock(tenantId, async (tx) => {
    const client = await clientFor(tx, tenantId, draft.revision);
    return createVoxCampaign(client, tenantId, draft);
  }, 180_000);
  logger.info('integrations.voximplant.campaign.created', {
    tenantId, actorId, campaignId: result.campaign.id, launch: draft.launch.mode, source: draft.source.type,
    eligible: result.audience.eligible, total: result.audience.total,
  });
  res.status(201).json(result);
}));


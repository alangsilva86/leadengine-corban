import type { Application, RequestHandler, Router } from 'express';

import type { Logger } from '../types/logger';
import { isDatabaseEnabled, prisma } from '../lib/prisma';
import { renderMetrics } from '../lib/metrics';
import { buildHealthPayload } from '../health';
import { authMiddleware, requireTenant } from '../middleware/auth';
import { requirePlatformAdmin } from '../middleware/platform-admin';
import { authRouter } from '../routes/auth';
import { integrationWebhooksRouter, webhooksRouter } from '../routes/webhooks';
import { leadEngineRouter } from '../routes/lead-engine';
import { aiRouter } from '../routes/ai';
import { crmRouter } from '../routes/crm';
import { ticketsRouter } from '../routes/tickets';
import { leadsRouter } from '../routes/leads';
import { contactsRouter } from '../routes/contacts';
import { contactTasksRouter } from '../routes/contact-tasks';
import { ticketMessagesRouter } from '../routes/messages.ticket';
import { contactMessagesRouter } from '../routes/messages.contact';
import { whatsappMessagesRouter } from '../routes/integrations/whatsapp.messages';
import { whatsappWebhookRouter } from '../routes/integrations/whatsapp.webhook';
import { voximplantRouter } from '../routes/integrations/voximplant';
import { whatsappUploadsRouter } from '../routes/whatsapp.uploads';
import { integrationsRouter } from '../routes/integrations';
import { campaignsRouter } from '../routes/campaigns';
import { queuesRouter } from '../routes/queues';
import { preferencesRouter } from '../routes/preferences';
import { tenantsRouter } from '../routes/tenants';
import { usersRouter } from '../routes/users';
import { outreachRouter } from '../routes/outreach';
import { contactConsentsRouter } from '../routes/contact-consents';
import { contactVinculosRouter } from '../routes/contact-vinculos';
import { contactSimulationsRouter, creditSimulationsRouter } from '../routes/credit-simulations';
import { margensCredentialsRouter, margensIntegrationRouter } from '../routes/integrations/margens';
import { metaPublicRouter, metaRouter, metaWebhookRouter } from '../routes/integrations/meta';
import { whatsappDebugRouter } from '../features/debug/routes/whatsapp-debug';
import { isWhatsappDebugToolsEnabled } from '../config/feature-flags';
import { errorHandler } from '../middleware/error-handler';
import { getBrokerBaseUrl } from '../config/whatsapp';
import { logAiConfiguration } from '../config/ai';
import { getReadinessState } from './readiness';

import {
  debugMessagesRouter as enabledDebugMessagesRouter,
  buildDisabledDebugMessagesRouter,
} from '../features/debug/routes/messages';

type CacheEntry<T> = { data: T; expiresAt: number };

const CACHE_TTL_MS = 15_000;
const debugCache = new Map<string, CacheEntry<unknown>>();

const getCachedValue = <T>(key: string): T | null => {
  const cached = debugCache.get(key);

  if (!cached) {
    return null;
  }

  if (cached.expiresAt <= Date.now()) {
    debugCache.delete(key);
    return null;
  }

  return cached.data as T;
};

const setCachedValue = <T>(key: string, data: T, ttlMs = CACHE_TTL_MS) => {
  debugCache.set(key, { data, expiresAt: Date.now() + ttlMs });
};

const parseNumberQueryParam = (value: unknown, { defaultValue, max, min = 0 }: { defaultValue: number; max?: number; min?: number }): number => {
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  const bounded = Number.isFinite(parsed) ? parsed : defaultValue;
  const withMin = Math.max(min ?? 0, bounded);

  if (typeof max === 'number') {
    return Math.min(max, withMin);
  }

  return withMin;
};

type AiAutoReplyPayload = {
  note: string;
  ok: true;
  timestamp: string;
  environment: string;
  openaiKeyConfigured: boolean;
  loggerTransports: { name: string; level: string }[];
  tenants: { id: string; slug: string }[];
};

type AiConfigDebugPayload = {
  ok: true;
  note: string;
  tenantId: string;
  scopeKey: string;
  config: {
    model: string;
    defaultMode: string;
    temperature: number;
    streamingEnabled: boolean;
    vectorStoreEnabled: boolean;
    vectorStoreIds: string[];
    confidenceThreshold: number | null;
    maxOutputTokens: number | null;
    updatedAt: string;
    createdAt: string;
  } | null;
};

type RegisterRoutersDeps = {
  logger: Logger;
  nodeEnv: string;
  debugMessagesRouter: Router;
};

export const buildDebugMessagesRouter = (shouldRegisterWhatsappDebugRoutes: boolean): Router =>
  shouldRegisterWhatsappDebugRoutes ? enabledDebugMessagesRouter : buildDisabledDebugMessagesRouter();

export const registerRouters = (app: Application, { logger, nodeEnv, debugMessagesRouter }: RegisterRoutersDeps) => {
  const debugRoutesEnabled = process.env.DEBUG_ROUTES === 'true' && nodeEnv !== 'production';
  const requireDebugRoutesEnabled: RequestHandler = (req, res, next) => {
    if (!debugRoutesEnabled) {
      res.status(404).json({
        error: 'Not Found',
        message: `Route ${req.originalUrl} not found`,
      });
      return;
    }
    next();
  };

  app.get('/metrics', async (_req, res) => {
    const payload = await renderMetrics();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(payload);
    logger.info('📈 Métricas Prometheus servidas', {
      endpoint: '/metrics',
      sizeInBytes: payload.length,
    });
  });

  app.get(['/health', '/healthz'], (_req, res) => {
    res.json({
      ...buildHealthPayload({ environment: nodeEnv }),
      readiness: getReadinessState(),
    });
  });

  app.get(['/ready', '/readiness'], async (_req, res) => {
    const readiness = getReadinessState();
    let databaseReady = false;
    if (readiness.ready && isDatabaseEnabled) {
      try {
        await prisma.$queryRaw`SELECT "stage" FROM "tickets" LIMIT 0`;
        await prisma.authSession.findFirst({ select: { id: true } });
        await prisma.inboundWebhookJob.findFirst({ select: { sequence: true } });
        await prisma.opportunity.findFirst({ select: { id: true } });
        await prisma.ticketNote.findFirst({ select: { id: true } });
        databaseReady = true;
      } catch {
        databaseReady = false;
      }
    }
    const ready = readiness.ready && databaseReady;
    const statusCode = ready ? 200 : 503;

    res.status(statusCode).json({
      ok: ready,
      status: ready || !readiness.ready ? readiness.status : 'starting',
      reason: readiness.ready && !databaseReady ? 'database or schema unavailable' : readiness.reason,
      since: readiness.since,
      lastReadyAt: readiness.lastReadyAt,
      lastNotReadyAt: readiness.lastNotReadyAt,
      transitions: readiness.transitions,
      metadata: readiness.metadata,
    });
  });

  app.get('/_diag/echo', (req, res) => {
    const payload = {
      ok: true,
      requestId: req.rid ?? null,
      method: req.method,
      path: req.originalUrl,
      headers: {
        'x-request-id': req.get('x-request-id') ?? null,
        'x-tenant-id': req.get('x-tenant-id') ?? null,
        authorization: req.get('authorization') ? true : false,
        'content-type': req.get('content-type') ?? null,
        'user-agent': req.get('user-agent') ?? null,
      },
    };

    res.status(200).json(payload);
  });

  app.get(
    '/_diag/ai-auto-reply',
    requireDebugRoutesEnabled,
    authMiddleware,
    requirePlatformAdmin,
    async (req, res) => {
    try {
      const { prisma } = await import('../lib/prisma.js');

      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
      const take = parseNumberQueryParam(req.query.take, { defaultValue: 25, max: 100, min: 1 });
      const skip = parseNumberQueryParam(req.query.skip, { defaultValue: 0, min: 0 });
      const cacheKey = `ai-auto-reply:${tenantId ?? 'all'}:${take}:${skip}`;

      const cachedResponse = getCachedValue<AiAutoReplyPayload>(cacheKey);

      if (cachedResponse) {
        logger.info('🔍 AI AUTO-REPLY DEBUG ENDPOINT CACHED', { tenantId, take, skip });
        res.status(200).json({ ...cachedResponse, cached: true });
        return;
      }

      const tenants = await prisma.tenant.findMany({
        ...(tenantId ? { where: { id: tenantId } } : {}),
        select: {
          id: true,
          slug: true,
        },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      });

      const payload = {
        note:
          'Endpoint de observabilidade para admins da plataforma: exibe status de AI Auto-Reply sem dados sensíveis.',
        ok: true,
        timestamp: new Date().toISOString(),
        environment: nodeEnv,
        openaiKeyConfigured: !!process.env.OPENAI_API_KEY,
        loggerTransports: logger.transports.map((transport: any) => ({
          name: String(transport?.name ?? 'unknown'),
          level: String(transport?.level ?? 'info'),
        })),
        tenants: tenants.map((t) => ({
          id: t.id,
          slug: t.slug,
        })),
      };

      setCachedValue(cacheKey, payload);
      logger.info('🔍 AI AUTO-REPLY DEBUG ENDPOINT ACCESSED', payload);
      res.status(200).json(payload);
    } catch (error) {
      logger.error('❌ Error in AI auto-reply debug endpoint', { error });
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
    }
  );

  app.use('/api/auth', authRouter);
  app.use('/api/integrations/whatsapp/instances', whatsappWebhookRouter);
  app.use('/api/integrations/voximplant', authMiddleware, voximplantRouter);
  app.use('/api/integrations', integrationWebhooksRouter);
  // Margens: credenciais para o ADMIN do tenant (sessão de usuário) e as rotas do contrato, autenticadas pela
  // assinatura da requisição — o tenant vem da credencial, por isso ficam fora do authMiddleware.
  app.use('/api/integrations/margens/credentials', authMiddleware, margensCredentialsRouter);
  app.use('/api/integrations/margens', margensIntegrationRouter);
  // Meta (Messenger, Instagram, Lead Ads): webhook e callbacks do login são públicos (assinatura/state assinado);
  // o resto exige sessão. Ver docs/meta-channels.md.
  app.use('/api/webhooks/meta', metaWebhookRouter);
  app.use('/api/integrations/meta', metaPublicRouter);
  app.use('/api/integrations/meta', authMiddleware, metaRouter);
  app.use('/api/webhooks', webhooksRouter);
  app.use('/api/lead-engine', authMiddleware, requireTenant, leadEngineRouter);
  app.use('/api/ai', authMiddleware, requireTenant, aiRouter);
  app.use('/api/crm', authMiddleware, crmRouter);
  app.use(
    '/api/debug/wa',
    (req, res, next) => {
      if (!isWhatsappDebugToolsEnabled()) {
        res.status(404).json({
          error: 'Not Found',
          message: `Route ${req.originalUrl} not found`,
        });
        return;
      }
      next();
    },
    authMiddleware,
    requirePlatformAdmin,
    whatsappDebugRouter,
  );
  if (debugRoutesEnabled) {
    app.use('/api', authMiddleware, requirePlatformAdmin, debugMessagesRouter);
  }

  app.use('/api/tickets', authMiddleware, requireTenant, ticketsRouter);
  app.use('/api/leads', authMiddleware, requireTenant, leadsRouter);
  app.use('/api/contacts', authMiddleware, contactConsentsRouter);
  app.use('/api/contacts', authMiddleware, contactVinculosRouter);
  app.use('/api/contacts', authMiddleware, contactSimulationsRouter);
  app.use('/api/credit-simulations', authMiddleware, creditSimulationsRouter);
  app.use('/api/contacts', authMiddleware, contactsRouter);
  app.use('/api/outreach', authMiddleware, outreachRouter);
  app.use('/api/tasks', authMiddleware, contactTasksRouter);
  app.use('/api', authMiddleware, requireTenant, ticketMessagesRouter);
  app.use('/api', authMiddleware, contactMessagesRouter);
  app.use('/api', authMiddleware, whatsappMessagesRouter);
  app.use('/api', authMiddleware, whatsappUploadsRouter);
  app.use('/api/integrations', authMiddleware, integrationsRouter);
  app.use('/api/campaigns', authMiddleware, requireTenant, campaignsRouter);
  app.use('/api/queues', authMiddleware, requireTenant, queuesRouter);
  app.use('/api/tenants', authMiddleware, requireTenant, tenantsRouter);
  app.use('/api/users', authMiddleware, requireTenant, usersRouter);
  app.use('/api', authMiddleware, preferencesRouter);

  const rootAvailabilityPayload = {
    status: 'ok',
    environment: nodeEnv,
  };

  app.get('/', (_req, res) => {
    res.status(200).json(rootAvailabilityPayload);
  });

  app.head('/', (_req, res) => {
    const payloadString = JSON.stringify(rootAvailabilityPayload);

    res
      .status(200)
      .set({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payloadString).toString(),
      })
      .end();
  });

  app.get('/_debug/ai-config', requireDebugRoutesEnabled, authMiddleware, requirePlatformAdmin, async (req, res) => {
    try {
      const { prisma } = await import('../lib/prisma.js');

      // Sem tenant padrão: a rota de depuração exige o tenant explícito.
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
      if (!tenantId) {
        res.status(400).json({ ok: false, error: 'tenantId é obrigatório.' });
        return;
      }
      const scopeKey = typeof req.query.scopeKey === 'string' ? req.query.scopeKey : '__global__';
      const cacheKey = `ai-config:${tenantId}:${scopeKey}`;

      const cached = getCachedValue<AiConfigDebugPayload>(cacheKey);

      if (cached) {
        res.json({ ...cached, cached: true });
        return;
      }

      const aiConfig = await prisma.aiConfig.findUnique({
        where: { tenantId_scopeKey: { tenantId, scopeKey } },
        select: {
          model: true,
          defaultMode: true,
          temperature: true,
          streamingEnabled: true,
          vectorStoreEnabled: true,
          vectorStoreIds: true,
          confidenceThreshold: true,
          maxOutputTokens: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      const payload: AiConfigDebugPayload = {
        ok: true,
        note:
          'Observabilidade: mostra configuração de AI por tenant/scope apenas para administradores, sem prompts ou segredos.',
        tenantId,
        scopeKey,
        config: aiConfig
          ? {
              model: aiConfig.model,
              defaultMode: aiConfig.defaultMode,
              temperature: aiConfig.temperature,
              streamingEnabled: aiConfig.streamingEnabled,
              vectorStoreEnabled: aiConfig.vectorStoreEnabled,
              vectorStoreIds: aiConfig.vectorStoreIds,
              confidenceThreshold: aiConfig.confidenceThreshold,
              maxOutputTokens: aiConfig.maxOutputTokens,
              updatedAt: aiConfig.updatedAt.toISOString(),
              createdAt: aiConfig.createdAt.toISOString(),
            }
          : null,
      };

      setCachedValue(cacheKey, payload);
      res.json(payload);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.post(
    '/_debug/ai-config/update',
    requireDebugRoutesEnabled,
    authMiddleware,
    requirePlatformAdmin,
    async (req, res) => {
    try {
      const { prisma } = await import('../lib/prisma.js');
      const tenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '';
      if (!tenantId) {
        res.status(400).json({ ok: false, error: 'tenantId é obrigatório.' });
        return;
      }
      const scopeKey = typeof req.body?.scopeKey === 'string' ? req.body.scopeKey : '__global__';

      const updated = await prisma.aiConfig.update({
        where: { tenantId_scopeKey: { tenantId, scopeKey } },
        data: { defaultMode: 'IA_AUTO' },
      });

      debugCache.delete(`ai-config:${tenantId}:${scopeKey}`);
      res.json({ success: true, tenantId, scopeKey, updatedFields: { defaultMode: updated.defaultMode } });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
    }
  );

  app.use(errorHandler);

  app.use('*', (req, res) => {
    res.status(404).json({
      error: 'Not Found',
      message: `Route ${req.originalUrl} not found`,
    });
  });

  logger.info('💬 WhatsApp transport initialized using broker', {
    baseUrl: getBrokerBaseUrl(),
  });
  logAiConfiguration();
};

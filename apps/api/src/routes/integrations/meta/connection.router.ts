import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';

import { getMetaConfig, type MetaConfig } from '../../../config/meta';
import { asyncHandler } from '../../../middleware/error-handler';
import { requireRoles } from '../../../middleware/policies';
import { IntegrationSecretsNotConfiguredError } from '../../../services/integrations/margens/secret-box';
import {
  serializeMetaAssets,
  serializeMetaAssetWithUser,
  type MetaAssetView,
} from '../../../services/integrations/meta/connection/assets';
import { connectSelections } from '../../../services/integrations/meta/connection/connect';
import { discoverPages, buildAuthorizationAssets } from '../../../services/integrations/meta/connection/discovery';
import { checkAssetHealth } from '../../../services/integrations/meta/connection/health';
import {
  assertQueuesBelongToTenant,
  disconnectAsset,
  findTenantAsset,
  updateAsset,
} from '../../../services/integrations/meta/connection/manage';
import {
  buildMetaLoginUrl,
  getAuthorizationToken,
  loadUsableAuthorization,
  loginConfigProblem,
  missingScopesFor,
} from '../../../services/integrations/meta/connection/oauth';
import { signOAuthState } from '../../../services/integrations/meta/connection/oauth-state';
import { describeMetaIssue, MetaGraphError } from '../../../services/integrations/meta/errors';
import { createMetaGraphClient } from '../../../services/integrations/meta/graph-client';
import { prisma } from '../../../lib/prisma';
import { respondWithValidationError } from '../../../utils/http-validation';

/**
 * Conexão com a Meta (docs/meta-channels.md § 5.1), montada em /api/integrations/meta com sessão e tenant.
 * Leitura: ADMIN e SUPERVISOR. Escrita: só ADMIN. Sem META_APP_ID/SECRET, só `/status` responde (configured: false);
 * o resto devolve 503 META_NOT_CONFIGURED.
 */
export const metaConnectionRouter: Router = Router();

const canRead = requireRoles('ADMIN', 'SUPERVISOR');
const canWrite = requireRoles('ADMIN');

type ConfiguredRequest = Request & { metaConfig?: MetaConfig };

const notConfigured = (res: Response, message = 'A integração com a Meta não está configurada nesta instalação.') =>
  res.status(503).json({ success: false, error: { code: 'META_NOT_CONFIGURED', message } });

const requireConfigured = (req: Request, res: Response, next: NextFunction) => {
  const config = getMetaConfig();
  if (!config) {
    notConfigured(res);
    return;
  }
  (req as ConfiguredRequest).metaConfig = config;
  next();
};

const configOf = (req: Request) => (req as ConfiguredRequest).metaConfig!;
const clientOf = (req: Request) => createMetaGraphClient({ config: configOf(req) });

/** Erros da Graph e do cofre em respostas legíveis; o resto segue para o errorHandler. */
const withMetaErrors =
  (handler: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof MetaGraphError) {
        const { code, title, action, helpUrl } = describeMetaIssue(error.issue);
        res.status(502).json({
          success: false,
          error: {
            code: 'META_GRAPH_ERROR',
            message: title,
            details: { issue: { code, title, action, ...(helpUrl ? { helpUrl } : {}) }, technical: error.toTechnicalDetails() },
          },
        });
        return;
      }
      if (error instanceof IntegrationSecretsNotConfiguredError) {
        notConfigured(res, 'Defina INTEGRATION_CREDENTIALS_ENCRYPTION_KEY no servidor para usar a integração com a Meta.');
        return;
      }
      throw error;
    }
  };

const IdSchema = z.string().trim().min(1).max(100);
const IdParamsSchema = z.object({ id: IdSchema });
const PageIdSchema = z.string().trim().regex(/^\d{1,30}$/, 'pageId inválido');

const StartBodySchema = z
  .object({ purpose: z.enum(['messaging', 'leads']), reconnectAssetId: IdSchema.optional() })
  .strict();

const ConnectBodySchema = z
  .object({
    authorizationId: IdSchema,
    selections: z
      .array(
        z
          .object({
            pageId: PageIdSchema,
            messenger: z.boolean(),
            instagram: z.boolean(),
            leads: z.boolean(),
            queueId: IdSchema.nullable().optional(),
          })
          .strict()
          .refine((value) => value.messenger || value.instagram || value.leads, {
            message: 'Marque ao menos Messenger, Instagram ou Lead Ads.',
          })
      )
      .min(1)
      .max(100)
      .refine((items) => new Set(items.map((item) => item.pageId)).size === items.length, {
        message: 'Página repetida na seleção.',
      }),
  })
  .strict();

const PatchBodySchema = z
  .object({
    messagingEnabled: z.boolean().optional(),
    leadsEnabled: z.boolean().optional(),
    queueId: IdSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nada para alterar.' });

const ListenQuerySchema = z.object({ since: z.string().datetime({ offset: true }).optional() });

metaConnectionRouter.get(
  '/status',
  canRead,
  asyncHandler(async (req: Request, res: Response) => {
    const config = getMetaConfig();
    const tenantId = req.user!.tenantId;
    const rows = await prisma.metaAsset.findMany({
      where: { tenantId },
      orderBy: [{ pageId: 'asc' }, { kind: 'asc' }],
    });
    const assets: MetaAssetView[] = await serializeMetaAssets(rows);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        configured: Boolean(config),
        leadsLoginAvailable: Boolean(config?.loginConfigIds.leads),
        humanAgentEnabled: Boolean(config?.humanAgentEnabled),
        assets,
        attention: assets.filter((asset) => asset.status !== 'ACTIVE').length,
      },
    });
  })
);

metaConnectionRouter.post(
  '/oauth/start',
  canWrite,
  requireConfigured,
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = StartBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      respondWithValidationError(res, parsed.error.issues);
      return;
    }
    const config = configOf(req);
    const problem = loginConfigProblem(config, parsed.data.purpose);
    if (problem) {
      notConfigured(res, problem);
      return;
    }
    if (parsed.data.reconnectAssetId) await findTenantAsset(req.user!.tenantId, parsed.data.reconnectAssetId);
    const { state } = signOAuthState(
      {
        tenantId: req.user!.tenantId,
        userId: req.user!.id,
        purpose: parsed.data.purpose,
        reconnectAssetId: parsed.data.reconnectAssetId ?? null,
      },
      { appSecret: config.appSecret }
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: { url: buildMetaLoginUrl(config, parsed.data.purpose, state), state } });
  })
);

metaConnectionRouter.get(
  '/authorizations/:id/assets',
  canRead,
  requireConfigured,
  asyncHandler(
    withMetaErrors(async (req: Request, res: Response) => {
      const params = IdParamsSchema.safeParse(req.params);
      if (!params.success) {
        respondWithValidationError(res, params.error.issues);
        return;
      }
      const authorization = await loadUsableAuthorization({
        authorizationId: params.data.id,
        tenantId: req.user!.tenantId,
        userId: req.user!.id,
      });
      const purpose = authorization.purpose === 'leads' ? 'leads' : 'messaging';
      const pages = await discoverPages(clientOf(req), getAuthorizationToken(authorization));
      const data = await buildAuthorizationAssets({
        authorizationId: authorization.id,
        purpose,
        tenantId: req.user!.tenantId,
        grantedScopes: authorization.grantedScopes,
        missingScopes: authorization.grantedScopes.length ? missingScopesFor(purpose, authorization.grantedScopes) : [],
        pages,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, data });
    })
  )
);

metaConnectionRouter.post(
  '/assets',
  canWrite,
  requireConfigured,
  asyncHandler(
    withMetaErrors(async (req: Request, res: Response) => {
      const parsed = ConnectBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        respondWithValidationError(res, parsed.error.issues);
        return;
      }
      const tenantId = req.user!.tenantId;
      await assertQueuesBelongToTenant(tenantId, parsed.data.selections.map((selection) => selection.queueId));
      const authorization = await loadUsableAuthorization({
        authorizationId: parsed.data.authorizationId,
        tenantId,
        userId: req.user!.id,
      });
      const data = await connectSelections({ client: clientOf(req), authorization, selections: parsed.data.selections });
      res.json({ success: true, data });
    })
  )
);

metaConnectionRouter.patch(
  '/assets/:id',
  canWrite,
  requireConfigured,
  asyncHandler(
    withMetaErrors(async (req: Request, res: Response) => {
      const params = IdParamsSchema.safeParse(req.params);
      const body = PatchBodySchema.safeParse(req.body ?? {});
      if (!params.success || !body.success) {
        respondWithValidationError(res, [...(params.success ? [] : params.error.issues), ...(body.success ? [] : body.error.issues)]);
        return;
      }
      const asset = await updateAsset(clientOf(req), req.user!.tenantId, params.data.id, body.data);
      res.json({ success: true, data: await serializeMetaAssetWithUser(asset) });
    })
  )
);

metaConnectionRouter.post(
  '/assets/:id/check',
  canWrite,
  requireConfigured,
  asyncHandler(
    withMetaErrors(async (req: Request, res: Response) => {
      const params = IdParamsSchema.safeParse(req.params);
      if (!params.success) {
        respondWithValidationError(res, params.error.issues);
        return;
      }
      const asset = await findTenantAsset(req.user!.tenantId, params.data.id);
      const checked = await checkAssetHealth(clientOf(req), asset);
      res.json({ success: true, data: await serializeMetaAssetWithUser(checked) });
    })
  )
);

metaConnectionRouter.delete(
  '/assets/:id',
  canWrite,
  requireConfigured,
  asyncHandler(
    withMetaErrors(async (req: Request, res: Response) => {
      const params = IdParamsSchema.safeParse(req.params);
      if (!params.success) {
        respondWithValidationError(res, params.error.issues);
        return;
      }
      await disconnectAsset(clientOf(req), req.user!.tenantId, params.data.id);
      res.json({ success: true, data: { id: params.data.id, deleted: true } });
    })
  )
);

metaConnectionRouter.get(
  '/assets/:id/listen',
  canRead,
  requireConfigured,
  asyncHandler(async (req: Request, res: Response) => {
    const params = IdParamsSchema.safeParse(req.params);
    const query = ListenQuerySchema.safeParse(req.query ?? {});
    if (!params.success || !query.success) {
      respondWithValidationError(res, [...(params.success ? [] : params.error.issues), ...(query.success ? [] : query.error.issues)]);
      return;
    }
    const asset = await findTenantAsset(req.user!.tenantId, params.data.id);
    const since = query.data.since ? new Date(query.data.since) : null;
    const lastEventAt = asset.lastEventAt ?? null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        received: Boolean(lastEventAt && (!since || lastEventAt.getTime() > since.getTime())),
        lastEventAt: lastEventAt ? lastEventAt.toISOString() : null,
      },
    });
  })
);

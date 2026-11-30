import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';
import { z } from 'zod';

import { logger } from '../../config/logger';
import { asyncHandler } from '../../middleware/error-handler';
import { requireTenant } from '../../middleware/auth';
import { createMargensRateLimiter, requireMargensSignature } from '../../middleware/margens-signature';
import { requireRoles } from '../../middleware/policies';
import {
  INTEGRATION_CONTRACT_VERSION,
  MAX_EVENTS_PER_REQUEST,
  MAX_FEEDBACK_PAGE,
  type LeadEngineFeedbackResponse,
  type MargensEventResult,
  type MargensEventsResponse,
  type MargensPingResponse,
} from '../../services/integrations/margens/contract';
import {
  CreateCredentialSchema,
  createMargensCredential,
  listMargensCredentials,
  revokeMargensCredential,
  serializeCredential,
} from '../../services/integrations/margens/credentials';
import { parseFeedbackQuery, readFeedbackPage } from '../../services/integrations/margens/feedback';
import { processMargensEvents } from '../../services/integrations/margens/process-events';
import { EventsRequestSchema } from '../../services/integrations/margens/schemas';
import { INTEGRATION_CREDENTIALS_KEY_ENV, IntegrationSecretsNotConfiguredError } from '../../services/integrations/margens/secret-box';
import { respondWithValidationError } from '../../utils/http-validation';

/**
 * Rotas do contrato Margens → LeadEngine (services/integrations/margens/contract.ts), montadas em
 * /api/integrations/margens SEM o authMiddleware de usuário: quem autentica é a assinatura da requisição, e o
 * tenant vem da credencial (keyId). O corpo nunca informa tenant.
 *
 *   POST /events    aplica até 100 eventos e devolve 200 com um resultado por evento, na mesma ordem (erro inesperado
 *                   ao aplicar um evento vira `retry` só para ele)
 *   GET  /feedback  fila de retorno do tenant (after + limit), em ordem crescente de `seq`
 *   GET  /ping      confere credencial, assinatura e relógio
 */
export const createMargensIntegrationRouter = (): Router => {
  const router: Router = Router();
  const rateLimiter = createMargensRateLimiter();
  const signed = [rateLimiter, asyncHandler(requireMargensSignature)];

  router.get(
    '/ping',
    ...signed,
    asyncHandler(async (_req: Request, res: Response) => {
      const body: MargensPingResponse = {
        ok: true,
        contractVersion: INTEGRATION_CONTRACT_VERSION,
        serverTime: new Date().toISOString(),
      };
      res.json(body);
    })
  );

  router.post(
    '/events',
    ...signed,
    asyncHandler(async (req: Request, res: Response) => {
      const { tenantId, keyId } = req.margensIntegration!;
      const rawBodyParseError = (req as Request & { rawBodyParseError?: SyntaxError | null }).rawBodyParseError;
      const parsed = rawBodyParseError ? null : EventsRequestSchema.safeParse(req.body);
      if (!parsed || !parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Envie { "events": [...] } com 1 a ${MAX_EVENTS_PER_REQUEST} eventos.`,
            details: { maxEvents: MAX_EVENTS_PER_REQUEST },
          },
        });
        return;
      }

      const { results, failures } = await processMargensEvents(tenantId, parsed.data.events);
      const count = (status: MargensEventResult['status']) => results.filter((result) => result.status === status).length;
      logger.info('integrations.margens.events.processed', {
        tenantId,
        keyId,
        received: results.length,
        applied: count('applied'),
        duplicate: count('duplicate'),
        rejected: count('rejected'),
        retry: failures.length,
      });

      // Contrato: requisição autenticada com envelope legível responde SEMPRE 200, um resultado por evento. O que
      // falhou por erro inesperado sai `retry` e o emissor reenvia só ele; os demais já estão confirmados.
      const body: MargensEventsResponse = { results };
      res.json(body);
    })
  );

  router.get(
    '/feedback',
    ...signed,
    asyncHandler(async (req: Request, res: Response) => {
      const { tenantId, keyId } = req.margensIntegration!;
      const query = parseFeedbackQuery(req.query as Record<string, unknown>);
      if (!query) {
        res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Use after=<seq> (opcional) e limit entre 1 e ${MAX_FEEDBACK_PAGE} (opcional).`,
            details: { maxLimit: MAX_FEEDBACK_PAGE },
          },
        });
        return;
      }
      // O tenant vem SÓ da credencial: não há parâmetro que faça uma chave ler a fila de outro tenant.
      const body: LeadEngineFeedbackResponse = await readFeedbackPage(tenantId, query);
      logger.info('integrations.margens.feedback.read', {
        tenantId,
        keyId,
        after: query.after === null ? null : query.after.toString(),
        limit: query.limit,
        returned: body.events.length,
        nextCursor: body.nextCursor,
        hasMore: body.hasMore,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(body);
    })
  );

  return router;
};

export const margensIntegrationRouter: Router = createMargensIntegrationRouter();

/**
 * /api/integrations/margens/credentials — credenciais da integração, só para ADMIN do tenant (mesmo critério das
 * configurações de outreach: authMiddleware + requireTenant + requireRoles('ADMIN')).
 */
const credentialsRouter: Router = Router();
credentialsRouter.use(requireTenant, requireRoles('ADMIN'));

const CredentialIdParamSchema = z.object({ credentialId: z.string().trim().min(1).max(60) });

credentialsRouter.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const credentials = await listMargensCredentials(req.user!.tenantId);
    res.json({ success: true, data: { items: credentials.map(serializeCredential) } });
  })
);

credentialsRouter.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = CreateCredentialSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      respondWithValidationError(res, parsed.error.issues);
      return;
    }
    try {
      const { credential, secret } = await createMargensCredential({
        tenantId: req.user!.tenantId,
        label: parsed.data.label,
        createdById: req.user!.id,
      });
      // O segredo só aparece nesta resposta: não é registrado em log e nenhuma outra rota o devolve.
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({ success: true, data: { ...serializeCredential(credential), secret } });
    } catch (error) {
      if (error instanceof IntegrationSecretsNotConfiguredError) {
        res.status(503).json({
          success: false,
          error: {
            code: error.code,
            message: `Defina ${INTEGRATION_CREDENTIALS_KEY_ENV} no servidor para usar a integração com o Margens.`,
          },
        });
        return;
      }
      throw error;
    }
  })
);

credentialsRouter.delete(
  '/:credentialId',
  asyncHandler(async (req: Request, res: Response) => {
    const params = CredentialIdParamSchema.safeParse(req.params);
    if (!params.success) {
      respondWithValidationError(res, params.error.issues);
      return;
    }
    const credential = await revokeMargensCredential({
      tenantId: req.user!.tenantId,
      credentialId: params.data.credentialId,
      revokedById: req.user!.id,
    });
    if (!credential) throw new NotFoundError('IntegrationCredential', params.data.credentialId);
    res.json({ success: true, data: serializeCredential(credential) });
  })
);

export { credentialsRouter as margensCredentialsRouter };

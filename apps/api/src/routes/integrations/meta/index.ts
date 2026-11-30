import { Router } from 'express';

import { requireTenant } from '../../../middleware/auth';
import { metaConnectionRouter } from './connection.router';
import { metaOauthPublicRouter } from './oauth-public.router';
import { metaLeadFormsRouter } from './lead-forms.router';
import { metaMessagingRouter } from './messaging.router';
import { metaWebhookRouter } from './webhook.router';

/**
 * Integração com a Meta (docs/meta-channels.md).
 *
 *   /api/integrations/meta/*   (público)   callback do login, deauthorize e data-deletion — autenticados pelo `state`
 *                                          assinado ou pelo `signed_request` da Meta, nunca por sessão
 *   /api/integrations/meta/*   (sessão)    status, login, ativos, formulários de Lead Ads
 *   /api/webhooks/meta         (público)   webhook único do app (assinatura X-Hub-Signature-256)
 */
export const metaPublicRouter: Router = Router();
metaPublicRouter.use(metaOauthPublicRouter);

export const metaRouter: Router = Router();
metaRouter.use(requireTenant);
metaRouter.use(metaConnectionRouter);
metaRouter.use(metaLeadFormsRouter);
metaRouter.use(metaMessagingRouter);

export { metaWebhookRouter };

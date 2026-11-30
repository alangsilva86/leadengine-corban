import { Router, type Request, type Response } from 'express';

import { getMetaConfig, type MetaConfig, type MetaLoginPurpose } from '../../../config/meta';
import { logger } from '../../../config/logger';
import { asyncHandler } from '../../../middleware/error-handler';
import { IntegrationSecretsNotConfiguredError } from '../../../services/integrations/margens/secret-box';
import { buildCallbackPage, type MetaCallbackMessage } from '../../../services/integrations/meta/connection/callback-page';
import {
  handleDataDeletion,
  handleDeauthorize,
  issueDeletionConfirmationCode,
  verifyDeletionConfirmationCode,
} from '../../../services/integrations/meta/connection/manage';
import { createAuthorizationFromCode } from '../../../services/integrations/meta/connection/oauth';
import {
  claimOAuthStateNonce,
  MetaOAuthStateError,
  verifyOAuthState,
  type MetaOAuthStatePayload,
} from '../../../services/integrations/meta/connection/oauth-state';
import { parseMetaSignedRequest } from '../../../services/integrations/meta/connection/signed-request';
import { MetaGraphError } from '../../../services/integrations/meta/errors';
import { createMetaGraphClient } from '../../../services/integrations/meta/graph-client';

/**
 * Rotas públicas da Meta (sem sessão), montadas em /api/integrations/meta:
 *
 *   GET  /oauth/callback          retorno do login: confere o `state` assinado, troca o code, grava a autorização e
 *                                 avisa o web (postMessage para FRONTEND_URL, ou redirecionamento)
 *   POST /deauthorize             usuário removeu o app (signed_request)
 *   POST /data-deletion           pedido de exclusão de dados (signed_request) → { url, confirmation_code }
 *   GET  /data-deletion/status    página de status do código de confirmação
 */
export const metaOauthPublicRouter: Router = Router();

const CALLBACK_ERRORS = {
  ACCESS_DENIED: 'Você cancelou o login na Meta. Nada foi conectado.',
  STATE_INVALID: 'Não conseguimos confirmar este login. Feche esta janela e clique em conectar de novo.',
  STATE_EXPIRED: 'O login demorou mais de 15 minutos. Feche esta janela e clique em conectar de novo.',
  STATE_REUSED: 'Este login já foi concluído. Feche esta janela e volte ao LeadEngine.',
  CODE_MISSING: 'A Meta não devolveu a autorização. Feche esta janela e tente de novo.',
  TOKEN_EXCHANGE_FAILED: 'A Meta recusou a autorização. Feche esta janela e tente de novo em alguns minutos.',
  NOT_CONFIGURED: 'A integração com a Meta não está configurada nesta instalação. Fale com o suporte.',
  UNEXPECTED: 'Algo deu errado ao concluir o login. Feche esta janela e tente de novo.',
} as const;

type CallbackErrorCode = keyof typeof CALLBACK_ERRORS;

const firstString = (value: unknown): string | null => {
  const item = Array.isArray(value) ? value[0] : value;
  return typeof item === 'string' && item.length > 0 && item.length <= 4096 ? item : null;
};

const fallbackUrl = (config: MetaConfig | null, params: Record<string, string>) => {
  if (!config?.webOrigin) return null;
  const url = new URL('/channels/meta', config.webOrigin);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
};

const sendPage = (res: Response, status: number, config: MetaConfig | null, message: MetaCallbackMessage) => {
  const redirectUrl =
    message.type === 'meta:authorized'
      ? fallbackUrl(config, { authorization: message.authorizationId, purpose: message.purpose })
      : fallbackUrl(config, { metaError: message.code, ...(message.purpose ? { purpose: message.purpose } : {}) });
  const page = buildCallbackPage({ message, webOrigin: config?.webOrigin ?? null, redirectUrl });
  res.status(status);
  for (const [name, value] of Object.entries(page.headers)) res.setHeader(name, value);
  res.send(page.html);
};

const sendError = (
  res: Response,
  status: number,
  config: MetaConfig | null,
  code: CallbackErrorCode,
  purpose?: MetaLoginPurpose
) =>
  sendPage(res, status, config, {
    source: 'leadengine-meta',
    type: 'meta:error',
    code,
    message: CALLBACK_ERRORS[code],
    ...(purpose ? { purpose } : {}),
  });

metaOauthPublicRouter.get(
  '/oauth/callback',
  asyncHandler(async (req: Request, res: Response) => {
    const config = getMetaConfig();
    if (!config) {
      sendError(res, 503, null, 'NOT_CONFIGURED');
      return;
    }

    let state: MetaOAuthStatePayload;
    try {
      state = verifyOAuthState(firstString(req.query.state), { appSecret: config.appSecret });
    } catch (error) {
      const reason = error instanceof MetaOAuthStateError ? error.reason : 'STATE_INVALID';
      // Cancelamento com state ruim continua sendo cancelamento para o usuário.
      if (firstString(req.query.error)) {
        sendError(res, 200, config, 'ACCESS_DENIED');
        return;
      }
      logger.warn('integrations.meta.oauth.state_rejected', { reason });
      sendError(res, 400, config, reason);
      return;
    }

    const metaError = firstString(req.query.error);
    if (metaError) {
      logger.info('integrations.meta.oauth.cancelled', {
        tenantId: state.tenantId,
        userId: state.userId,
        purpose: state.purpose,
        error: metaError.slice(0, 60),
        reason: (firstString(req.query.error_reason) ?? '').slice(0, 60),
      });
      sendError(res, 200, config, 'ACCESS_DENIED', state.purpose);
      return;
    }

    const code = firstString(req.query.code);
    if (!code) {
      sendError(res, 400, config, 'CODE_MISSING', state.purpose);
      return;
    }
    if (!claimOAuthStateNonce(state)) {
      sendError(res, 409, config, 'STATE_REUSED', state.purpose);
      return;
    }

    try {
      const authorization = await createAuthorizationFromCode(createMetaGraphClient({ config }), state, code);
      sendPage(res, 200, config, {
        source: 'leadengine-meta',
        type: 'meta:authorized',
        authorizationId: authorization.id,
        purpose: state.purpose,
        ...(state.reconnectAssetId ? { reconnectAssetId: state.reconnectAssetId } : {}),
      });
    } catch (error) {
      if (error instanceof IntegrationSecretsNotConfiguredError) {
        logger.error('integrations.meta.oauth.secret_box_missing', { tenantId: state.tenantId });
        sendError(res, 503, config, 'NOT_CONFIGURED', state.purpose);
        return;
      }
      if (error instanceof MetaGraphError) {
        logger.warn('integrations.meta.oauth.exchange_failed', {
          tenantId: state.tenantId,
          userId: state.userId,
          details: error.toTechnicalDetails(),
        });
        sendError(res, 502, config, 'TOKEN_EXCHANGE_FAILED', state.purpose);
        return;
      }
      logger.error('integrations.meta.oauth.callback_failed', {
        tenantId: state.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      sendError(res, 500, config, 'UNEXPECTED', state.purpose);
    }
  })
);

const readSignedRequest = (req: Request) => {
  const config = getMetaConfig();
  if (!config) return { config: null, payload: null };
  const body = (req.body ?? {}) as Record<string, unknown>;
  return { config, payload: parseMetaSignedRequest(firstString(body.signed_request), config.appSecret) };
};

const rejectSignedRequest = (res: Response, notConfigured: boolean) => {
  res.status(notConfigured ? 503 : 400).json({
    success: false,
    error: notConfigured
      ? { code: 'META_NOT_CONFIGURED', message: 'A integração com a Meta não está configurada nesta instalação.' }
      : { code: 'INVALID_SIGNED_REQUEST', message: 'signed_request ausente ou com assinatura inválida.' },
  });
};

metaOauthPublicRouter.post(
  '/deauthorize',
  asyncHandler(async (req: Request, res: Response) => {
    const { config, payload } = readSignedRequest(req);
    if (!config || !payload?.user_id) {
      rejectSignedRequest(res, !config);
      return;
    }
    const metaUserId = payload.user_id;
    // Responde já; a conferência dos tokens roda depois (a Meta espera resposta rápida).
    res.json({ success: true });
    setImmediate(() => {
      handleDeauthorize(createMetaGraphClient({ config }), metaUserId).catch((error: unknown) => {
        logger.error('integrations.meta.deauthorize.failed', { error: error instanceof Error ? error.message : String(error) });
      });
    });
  })
);

const apiBaseUrl = (config: MetaConfig, req: Request) => {
  if (config.oauthRedirectUri) return new URL(config.oauthRedirectUri).origin;
  return `${req.protocol}://${req.get('host') ?? 'localhost'}`;
};

metaOauthPublicRouter.post(
  '/data-deletion',
  asyncHandler(async (req: Request, res: Response) => {
    const { config, payload } = readSignedRequest(req);
    if (!config || !payload?.user_id) {
      rejectSignedRequest(res, !config);
      return;
    }
    await handleDataDeletion(payload.user_id);
    const confirmationCode = issueDeletionConfirmationCode(config.appSecret);
    const url = new URL('/api/integrations/meta/data-deletion/status', apiBaseUrl(config, req));
    url.searchParams.set('code', confirmationCode);
    // Formato exigido pela Meta (sem o envelope { success, data }).
    res.json({ url: url.toString(), confirmation_code: confirmationCode });
  })
);

metaOauthPublicRouter.get(
  '/data-deletion/status',
  asyncHandler(async (req: Request, res: Response) => {
    const config = getMetaConfig();
    const at = config ? verifyDeletionConfirmationCode(firstString(req.query.code), config.appSecret) : null;
    res.setHeader('Cache-Control', 'no-store');
    if (!at) {
      res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Código de confirmação não encontrado.' },
      });
      return;
    }
    res.json({
      success: true,
      data: {
        status: 'COMPLETED',
        completedAt: at.toISOString(),
        message: 'Os dados vinculados à sua conta da Meta foram apagados do LeadEngine.',
      },
    });
  })
);

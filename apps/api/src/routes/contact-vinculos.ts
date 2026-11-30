import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';
import { z } from 'zod';

import { asyncHandler } from '../middleware/error-handler';
import { requireTenant } from '../middleware/auth';
import { loadContactVinculos, requestMarginRefresh } from '../services/integrations/margens/vinculos';
import { ContactIdParamSchema, parseOrRespond } from './contacts/schemas';

/**
 * /api/contacts/:contactId/vinculos — vínculos e margens do contato (integração Margens) para a interface.
 * Autenticação normal de usuário; só enxerga contatos do próprio tenant.
 *
 *   GET  /:contactId/vinculos                               vínculos, margens e `refreshRequestedAt`
 *   POST /:contactId/vinculos/:vinculoId/refresh-request    pede nova leitura de margem ao Margens (202; 409 em 24 h)
 */
const router: Router = Router();

router.get(
  '/:contactId/vinculos',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(ContactIdParamSchema, req.params, res);
    if (!params) return;
    const data = await loadContactVinculos(req.user!.tenantId, params.contactId);
    if (!data) throw new NotFoundError('Contact', params.contactId);
    res.json({ success: true, data });
  })
);

const VinculoParamSchema = ContactIdParamSchema.extend({ vinculoId: z.string().trim().min(1).max(200) });

router.post(
  '/:contactId/vinculos/:vinculoId/refresh-request',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(VinculoParamSchema, req.params, res);
    if (!params) return;
    const user = req.user!;
    const result = await requestMarginRefresh({
      tenantId: user.tenantId,
      contactId: params.contactId,
      vinculoId: params.vinculoId,
      requestedBy: { id: user.id, displayName: user.name?.trim() || 'Atendente' },
    });
    if (result.status === 'not_found') throw new NotFoundError('ContactVinculo', params.vinculoId);
    if (result.status === 'already_requested') {
      res.locals.errorCode = 'REFRESH_ALREADY_REQUESTED';
      res.status(409).json({
        success: false,
        error: {
          code: 'REFRESH_ALREADY_REQUESTED',
          message: 'Já existe um pedido de nova leitura para este vínculo nas últimas 24 horas.',
          details: { requestedAt: result.requestedAt.toISOString(), retryAt: result.retryAt.toISOString() },
        },
      });
      return;
    }
    // 202: o pedido foi registrado na fila que o Margens busca; a leitura em si é feita por um operador de lá.
    res.status(202).json({ success: true, data: { requestedAt: result.requestedAt.toISOString() } });
  })
);

export { router as contactVinculosRouter };

import { Router, type Request, type Response } from 'express';
import { NotFoundError } from '@ticketz/core';
import { CREDIT_SIMULATION_DISCLAIMER, CREDIT_SIMULATION_LIMITS } from '../lib/credit-simulation';
import { z } from 'zod';

import { asyncHandler } from '../middleware/error-handler';
import { requireTenant } from '../middleware/auth';
import { requireRoles } from '../middleware/policies';
import {
  createCreditSimulation,
  getFatorcardSimulationOptions,
  isCreditSimulationBlockedError,
  listCreditSimulations,
  serializeCreditSimulation,
  DEFAULT_SIMULATION_PAGE,
  MAX_SIMULATION_PAGE,
} from '../services/simulations/credit-simulations';
import {
  CreateRateTableSchema,
  UpdateRateTableSchema,
  createRateTable,
  deleteRateTable,
  listRateTables,
  serializeRateTable,
  updateRateTable,
  type RateTableWriteResult,
} from '../services/simulations/rate-tables';
import {
  BENEFIT_WITHDRAWAL_PRODUCT,
  FATORCARD_BENEFIT_DISCLAIMER,
  FATORCARD_BENEFIT_TERMS,
  fatorcardRequestSchema,
} from '../services/simulations/fatorcard-catalog';
import { getFatorcardPotential } from '../services/simulations/fatorcard-potential';
import { respondWithValidationError } from '../utils/http-validation';
import { ContactIdParamSchema, parseOrRespond } from './contacts/schemas';

/**
 * Simulação de empréstimo Price e de saque benefício com coeficientes diários da Fatorcard.
 * Autenticação normal de usuário; tudo é filtrado pelo tenant da sessão.
 *
 * Montado em /api/contacts:
 *   POST /:contactId/vinculos/:vinculoId/simulations   grava a simulação (201).
 *   GET  /:contactId/vinculos/:vinculoId/simulations/fatorcard-options  consulta as condições publicadas do vínculo.
 *   GET  /:contactId/simulations[?vinculoId=&limit=]    histórico do contato ou de um vínculo, da mais nova para a
 *                                                      mais antiga
 * A simulação é imutável: não há PUT/PATCH/DELETE.
 *
 * Montado em /api/credit-simulations:
 *   GET    /fatorcard/potential  estima o potencial de saque benefício da carteira do tenant.
 *   GET    /rate-tables        tabelas de taxa do tenant (ADMIN vê todas; os demais, só as ativas)
 *   POST   /rate-tables        cria                         — só ADMIN
 *   PATCH  /rate-tables/:id    altera (inclusive ativar)    — só ADMIN
 *   DELETE /rate-tables/:id    apaga (204)                  — só ADMIN
 */

const { minInstallmentCents, maxInstallmentCents, minTermMonths, maxTermMonths, minMonthlyRateBps, maxMonthlyRateBps } = CREDIT_SIMULATION_LIMITS;

const sendError = (res: Response, status: number, code: string, message: string, details?: Record<string, unknown>): void => {
  res.locals.errorCode = code;
  res.status(status).json({ success: false, error: { code, message, ...(details ? { details } : {}) } });
};

/* ------------------------------------------------------------------ simulações do contato */

const contactSimulationsRouter: Router = Router();

const ResourceId = z.string().trim().min(1).max(120);
const SimulationParamsSchema = ContactIdParamSchema.extend({ vinculoId: ResourceId });

/** Só inteiros: dinheiro em centavos, prazo em meses, taxa em pontos-base (1,80% a.m. = 180). */
const CreateSimulationSchema = z
  .object({
    product: z.string().trim().min(1).max(40),
    installmentCents: z.number().int().min(minInstallmentCents).max(maxInstallmentCents),
    termMonths: z.number().int().min(minTermMonths).max(maxTermMonths),
    monthlyRateBps: z.number().int().min(minMonthlyRateBps).max(maxMonthlyRateBps).nullable().optional(),
    rateTableId: ResourceId.nullable().optional(),
    bank: z.string().max(120).nullable().optional(),
    fatorcard: fatorcardRequestSchema.optional(),
  })
  .strict();

contactSimulationsRouter.post(
  '/:contactId/vinculos/:vinculoId/simulations',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(SimulationParamsSchema, req.params, res);
    if (!params) return;
    const body = CreateSimulationSchema.safeParse(req.body ?? {});
    if (!body.success) {
      respondWithValidationError(res, body.error.issues);
      return;
    }
    const user = req.user!;
    try {
      const result = await createCreditSimulation({
        tenantId: user.tenantId,
        contactId: params.contactId,
        vinculoId: params.vinculoId,
        product: body.data.product,
        installmentCents: body.data.installmentCents,
        termMonths: body.data.termMonths,
        monthlyRateBps: body.data.monthlyRateBps ?? null,
        rateTableId: body.data.rateTableId ?? null,
        bank: body.data.bank ?? null,
        ...(body.data.fatorcard ? { fatorcard: body.data.fatorcard } : {}),
        author: { id: user.id, name: user.name?.trim() || 'Atendente' },
      });
      if (result.status === 'not_found') {
        throw new NotFoundError(result.resource, result.resource === 'Contact' ? params.contactId : params.vinculoId);
      }
      res.status(201).json({
        success: true,
        data: serializeCreditSimulation(result.simulation),
        meta: { disclaimer: result.simulation.product === BENEFIT_WITHDRAWAL_PRODUCT ? FATORCARD_BENEFIT_DISCLAIMER : CREDIT_SIMULATION_DISCLAIMER },
      });
    } catch (error) {
      if (isCreditSimulationBlockedError(error)) {
        sendError(res, error.status, error.code, error.message, error.details);
        return;
      }
      throw error;
    }
  })
);

contactSimulationsRouter.get(
  '/:contactId/vinculos/:vinculoId/simulations/fatorcard-options',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(SimulationParamsSchema, req.params, res);
    if (!params) return;
    try {
      const result = await getFatorcardSimulationOptions({ ...params, tenantId: req.user!.tenantId });
      if (result.status === 'not_found') {
        throw new NotFoundError(result.resource, result.resource === 'Contact' ? params.contactId : params.vinculoId);
      }
      res.json({ success: true, data: result.data, meta: { disclaimer: FATORCARD_BENEFIT_DISCLAIMER } });
    } catch (error) {
      if (isCreditSimulationBlockedError(error)) {
        sendError(res, error.status, error.code, error.message, error.details);
        return;
      }
      throw error;
    }
  })
);

const ListQuerySchema = z.object({
  vinculoId: ResourceId.optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .refine((value) => value >= 1 && value <= MAX_SIMULATION_PAGE)
    .optional(),
});

contactSimulationsRouter.get(
  '/:contactId/simulations',
  requireTenant,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parseOrRespond(ContactIdParamSchema, req.params, res);
    if (!params) return;
    const query = ListQuerySchema.safeParse(req.query);
    if (!query.success) {
      respondWithValidationError(res, query.error.issues);
      return;
    }
    const simulations = await listCreditSimulations({
      tenantId: req.user!.tenantId,
      contactId: params.contactId,
      vinculoId: query.data.vinculoId ?? null,
      limit: query.data.limit ?? DEFAULT_SIMULATION_PAGE,
    });
    if (!simulations) throw new NotFoundError('Contact', params.contactId);
    res.json({ success: true, data: { items: simulations.map(serializeCreditSimulation) } });
  })
);

/* ------------------------------------------------------------------ tabelas de taxa do tenant */

const creditSimulationsRouter: Router = Router();
creditSimulationsRouter.use(requireTenant);

const FatorcardPotentialQuery = z.object({
  termMonths: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.literal(FATORCARD_BENEFIT_TERMS)).optional(),
  table: z.string().trim().min(1).max(120).optional(),
});

creditSimulationsRouter.get(
  '/fatorcard/potential',
  asyncHandler(async (req: Request, res: Response) => {
    const query = FatorcardPotentialQuery.safeParse(req.query);
    if (!query.success) {
      respondWithValidationError(res, query.error.issues);
      return;
    }
    try {
      const data = await getFatorcardPotential({
        tenantId: req.user!.tenantId,
        termMonths: query.data.termMonths ?? 72,
        table: query.data.table ?? 'Normal',
      });
      res.json({ success: true, data, meta: { disclaimer: FATORCARD_BENEFIT_DISCLAIMER } });
    } catch (error) {
      if (isCreditSimulationBlockedError(error)) {
        sendError(res, error.status, error.code, error.message, error.details);
        return;
      }
      throw error;
    }
  })
);

const adminOnly = requireRoles('ADMIN');
const RateTableParamsSchema = z.object({ id: ResourceId });

const sendRateTableResult = (res: Response, result: RateTableWriteResult, id: string, successStatus = 200): void => {
  if (result.status === 'not_found') throw new NotFoundError('CreditRateTable', id);
  if (result.status === 'name_taken') {
    sendError(res, 409, 'RATE_TABLE_NAME_TAKEN', 'Já existe uma tabela de taxa com este nome.');
    return;
  }
  if (result.status === 'invalid_term') {
    sendError(res, 400, 'VALIDATION_ERROR', 'O prazo máximo não pode ser menor que o mínimo.', {
      errors: [{ field: 'maxTermMonths', message: 'O prazo máximo não pode ser menor que o mínimo.' }],
    });
    return;
  }
  res.status(successStatus).json({ success: true, data: serializeRateTable(result.table) });
};

creditSimulationsRouter.get(
  '/rate-tables',
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;
    // Tabela desativada é assunto de quem administra: o atendente só vê o que pode usar.
    const tables = await listRateTables(user.tenantId, { includeInactive: user.role === 'ADMIN' });
    res.json({ success: true, data: { items: tables.map(serializeRateTable) }, meta: { limits: CREDIT_SIMULATION_LIMITS } });
  })
);

creditSimulationsRouter.post(
  '/rate-tables',
  adminOnly,
  asyncHandler(async (req: Request, res: Response) => {
    const body = CreateRateTableSchema.safeParse(req.body ?? {});
    if (!body.success) {
      respondWithValidationError(res, body.error.issues);
      return;
    }
    sendRateTableResult(res, await createRateTable(req.user!.tenantId, body.data, req.user!.id), '', 201);
  })
);

creditSimulationsRouter.patch(
  '/rate-tables/:id',
  adminOnly,
  asyncHandler(async (req: Request, res: Response) => {
    const params = RateTableParamsSchema.safeParse(req.params);
    const body = UpdateRateTableSchema.safeParse(req.body ?? {});
    if (!params.success || !body.success) {
      respondWithValidationError(res, [...(params.success ? [] : params.error.issues), ...(body.success ? [] : body.error.issues)]);
      return;
    }
    sendRateTableResult(res, await updateRateTable(req.user!.tenantId, params.data.id, body.data, req.user!.id), params.data.id);
  })
);

creditSimulationsRouter.delete(
  '/rate-tables/:id',
  adminOnly,
  asyncHandler(async (req: Request, res: Response) => {
    const params = RateTableParamsSchema.safeParse(req.params);
    if (!params.success) {
      respondWithValidationError(res, params.error.issues);
      return;
    }
    const removed = await deleteRateTable(req.user!.tenantId, params.data.id);
    if (!removed) throw new NotFoundError('CreditRateTable', params.data.id);
    res.status(204).end();
  })
);

export { contactSimulationsRouter, creditSimulationsRouter };

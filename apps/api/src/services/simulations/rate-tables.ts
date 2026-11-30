import type { CreditRateTable, Prisma } from '@prisma/client';
import { CREDIT_SIMULATION_LIMITS } from '../../lib/credit-simulation';
import { z } from 'zod';

import { prisma } from '../../lib/prisma';

/**
 * Tabelas de taxa do tenant para a simulação de crédito: uma lista simples que o ADMIN mantém (nome, banco opcional,
 * taxa mensal em pontos-base, prazo mínimo e máximo, ativa). Não há integração com banco: é o que o correspondente
 * digitou. Toda leitura e escrita é filtrada pelo tenant.
 */

const { minMonthlyRateBps, maxMonthlyRateBps, minTermMonths, maxTermMonths } = CREDIT_SIMULATION_LIMITS;

export const RATE_TABLE_NAME_MAX = 120;

const name = z.string().trim().min(1).max(RATE_TABLE_NAME_MAX);
const bank = z
  .string()
  .max(RATE_TABLE_NAME_MAX)
  .transform((value) => value.trim() || null)
  .nullable();
const rate = z.number().int().min(minMonthlyRateBps).max(maxMonthlyRateBps);
const term = z.number().int().min(minTermMonths).max(maxTermMonths);

export const CreateRateTableSchema = z
  .object({
    name,
    bank: bank.optional(),
    monthlyRateBps: rate,
    minTermMonths: term,
    maxTermMonths: term,
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.minTermMonths <= value.maxTermMonths, { path: ['maxTermMonths'], message: 'O prazo máximo não pode ser menor que o mínimo.' });

export const UpdateRateTableSchema = z
  .object({
    name: name.optional(),
    bank: bank.optional(),
    monthlyRateBps: rate.optional(),
    minTermMonths: term.optional(),
    maxTermMonths: term.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined), { message: 'Informe ao menos um campo.' });

export type CreateRateTableInput = z.infer<typeof CreateRateTableSchema>;
export type UpdateRateTableInput = z.infer<typeof UpdateRateTableSchema>;

export type RateTableWriteResult =
  | { status: 'ok'; table: CreditRateTable }
  | { status: 'not_found' }
  | { status: 'name_taken' }
  | { status: 'invalid_term' };

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

export const serializeRateTable = (table: CreditRateTable) => ({
  id: table.id,
  name: table.name,
  bank: table.bank,
  monthlyRateBps: table.monthlyRateBps,
  minTermMonths: table.minTermMonths,
  maxTermMonths: table.maxTermMonths,
  isActive: table.isActive,
  createdAt: table.createdAt.toISOString(),
  updatedAt: table.updatedAt.toISOString(),
});

/** Tabelas do tenant por nome. `includeInactive: false` é o que o atendente vê ao simular. */
export const listRateTables = (tenantId: string, { includeInactive }: { includeInactive: boolean }): Promise<CreditRateTable[]> =>
  prisma.creditRateTable.findMany({
    where: { tenantId, ...(includeInactive ? {} : { isActive: true }) },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });

export const createRateTable = async (tenantId: string, input: CreateRateTableInput, actorId: string): Promise<RateTableWriteResult> => {
  const taken = await prisma.creditRateTable.findFirst({ where: { tenantId, name: input.name }, select: { id: true } });
  if (taken) {
    return { status: 'name_taken' };
  }
  try {
    const table = await prisma.creditRateTable.create({
      data: {
        tenantId,
        name: input.name,
        bank: input.bank ?? null,
        monthlyRateBps: input.monthlyRateBps,
        minTermMonths: input.minTermMonths,
        maxTermMonths: input.maxTermMonths,
        isActive: input.isActive ?? true,
        createdById: actorId,
        updatedById: actorId,
      },
    });
    return { status: 'ok', table };
  } catch (error) {
    // Duas criações simultâneas com o mesmo nome: o índice único decide.
    if (isUniqueViolation(error)) return { status: 'name_taken' };
    throw error;
  }
};

export const updateRateTable = async (tenantId: string, id: string, input: UpdateRateTableInput, actorId: string): Promise<RateTableWriteResult> => {
  const current = await prisma.creditRateTable.findFirst({ where: { id, tenantId } });
  if (!current) {
    return { status: 'not_found' };
  }
  // O intervalo de prazo é conferido com o que resulta da mudança (só um dos dois lados pode ter vindo).
  if ((input.minTermMonths ?? current.minTermMonths) > (input.maxTermMonths ?? current.maxTermMonths)) {
    return { status: 'invalid_term' };
  }
  if (input.name !== undefined && input.name !== current.name) {
    const taken = await prisma.creditRateTable.findFirst({ where: { tenantId, name: input.name }, select: { id: true } });
    if (taken && taken.id !== current.id) {
      return { status: 'name_taken' };
    }
  }
  const data: Prisma.CreditRateTableUpdateManyMutationInput = { updatedById: actorId };
  if (input.name !== undefined) data.name = input.name;
  if (input.bank !== undefined) data.bank = input.bank;
  if (input.monthlyRateBps !== undefined) data.monthlyRateBps = input.monthlyRateBps;
  if (input.minTermMonths !== undefined) data.minTermMonths = input.minTermMonths;
  if (input.maxTermMonths !== undefined) data.maxTermMonths = input.maxTermMonths;
  if (input.isActive !== undefined) data.isActive = input.isActive;
  try {
    // updateMany com o tenant no filtro: nunca alcança a tabela de outro tenant, mesmo com o id certo.
    const updated = await prisma.creditRateTable.updateMany({ where: { id: current.id, tenantId }, data });
    if (updated.count === 0) {
      return { status: 'not_found' };
    }
  } catch (error) {
    if (isUniqueViolation(error)) return { status: 'name_taken' };
    throw error;
  }
  const table = await prisma.creditRateTable.findFirst({ where: { id: current.id, tenantId } });
  return table ? { status: 'ok', table } : { status: 'not_found' };
};

/**
 * Apaga a tabela. As simulações já feitas com ela continuam intactas: guardam a cópia do nome, do banco e da taxa
 * (o vínculo com a tabela é anulado pelo banco, ON DELETE SET NULL).
 */
export const deleteRateTable = async (tenantId: string, id: string): Promise<boolean> => {
  const removed = await prisma.creditRateTable.deleteMany({ where: { id, tenantId } });
  return removed.count > 0;
};

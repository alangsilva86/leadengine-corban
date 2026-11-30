import type { ContactVinculoMargin, CreditSimulation } from '@prisma/client';
import {
  MARGIN_STALE_AFTER_DAYS,
  isMarginReadingStale,
  isSimulatedMarginProduct,
  simulatePayrollLoan,
  type SimulatedMarginProduct,
} from '../../lib/credit-simulation';

import { prisma } from '../../lib/prisma';
import { emitSimulationCreated } from '../integrations/margens/feedback-emitters';

/**
 * Simulação de crédito consignado de UM vínculo e UM produto.
 *
 * O cálculo é a função pura de `@ticketz/contracts` (Tabela Price, centavos inteiros). Aqui ficam as regras, que
 * valem no SERVIDOR (a tela só as antecipa):
 *   - só o empréstimo (`PAYROLL_LOAN`) é simulado nesta versão; cartões têm outra mecânica e ficam fora;
 *   - contato com óbito informado ou vínculo suprimido pela origem: não simula;
 *   - precisa haver margem DISPONÍVEL lida para o produto, e a parcela não pode passar da margem livre;
 *   - margem lida há mais de 30 dias: simula, e a simulação fica marcada (`marginStale`);
 *   - com tabela de taxa, a taxa e o banco são os da tabela e o prazo precisa caber nela.
 * A simulação é imutável: nova simulação = novo registro (não existe caminho de atualização). Ao criar, sai
 * `simulation.created` na fila de retorno do Margens, só com o vínculo simulado.
 */

export type CreditSimulationBlockCode =
  | 'PRODUCT_NOT_SUPPORTED'
  | 'CONTACT_DECEASED'
  | 'VINCULO_SUPPRESSED'
  | 'MARGIN_UNAVAILABLE'
  | 'INSTALLMENT_ABOVE_MARGIN'
  | 'RATE_REQUIRED'
  | 'RATE_TABLE_NOT_FOUND'
  | 'RATE_TABLE_INACTIVE'
  | 'RATE_TABLE_CHANGED'
  | 'TERM_OUTSIDE_RATE_TABLE';

const BLOCK_STATUS: Record<CreditSimulationBlockCode, number> = {
  PRODUCT_NOT_SUPPORTED: 422,
  CONTACT_DECEASED: 409,
  VINCULO_SUPPRESSED: 409,
  MARGIN_UNAVAILABLE: 422,
  INSTALLMENT_ABOVE_MARGIN: 422,
  RATE_REQUIRED: 400,
  RATE_TABLE_NOT_FOUND: 404,
  RATE_TABLE_INACTIVE: 422,
  RATE_TABLE_CHANGED: 409,
  TERM_OUTSIDE_RATE_TABLE: 422,
};

const BLOCK_MESSAGES: Record<CreditSimulationBlockCode, string> = {
  PRODUCT_NOT_SUPPORTED:
    'Nesta versão só o empréstimo consignado é simulado. Cartão consignado e cartão benefício dependem do limite e das regras de saque de cada banco.',
  CONTACT_DECEASED: 'Óbito informado para este contato: não é possível simular.',
  VINCULO_SUPPRESSED: 'Este vínculo está marcado como não contatar pela origem: não é possível simular.',
  MARGIN_UNAVAILABLE: 'Não há margem disponível lida para este produto neste vínculo.',
  INSTALLMENT_ABOVE_MARGIN: 'A parcela passa da margem livre lida para este produto.',
  RATE_REQUIRED: 'Escolha uma tabela de taxa ou informe a taxa mensal.',
  RATE_TABLE_NOT_FOUND: 'Tabela de taxa não encontrada.',
  RATE_TABLE_INACTIVE: 'Esta tabela de taxa está desativada.',
  RATE_TABLE_CHANGED: 'A taxa desta tabela mudou. Confira o resultado com a taxa atual e salve de novo.',
  TERM_OUTSIDE_RATE_TABLE: 'O prazo está fora do intervalo aceito por esta tabela de taxa.',
};

/** Recusa de regra de negócio: a rota responde `{ success:false, error:{ code, message, details } }` com `status`. */
export class CreditSimulationBlockedError extends Error {
  public readonly status: number;
  constructor(
    public readonly code: CreditSimulationBlockCode,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(BLOCK_MESSAGES[code]);
    this.name = 'CreditSimulationBlockedError';
    this.status = BLOCK_STATUS[code];
  }
}

export const isCreditSimulationBlockedError = (error: unknown): error is CreditSimulationBlockedError =>
  error instanceof CreditSimulationBlockedError;

type MarginReading = Pick<ContactVinculoMargin, 'product' | 'availableCents' | 'availability' | 'observedAt'>;

export type SimulationMarginBasis = {
  product: SimulatedMarginProduct;
  marginAvailableCents: number;
  marginObservedAt: Date;
  marginStale: boolean;
};

/**
 * As regras de bloqueio, puras (sem banco): devolvem a margem que a simulação vai usar ou lançam a recusa.
 * Ordem: produto → óbito → vínculo suprimido → margem disponível → parcela dentro da margem.
 */
export const resolveSimulationBasis = ({
  product,
  installmentCents,
  contact,
  vinculo,
  margins,
  now,
}: {
  product: string;
  installmentCents: number;
  contact: { deceasedAt: Date | null };
  vinculo: { suppressedAt: Date | null; suppressionReason?: string | null };
  margins: readonly MarginReading[];
  now: Date;
}): SimulationMarginBasis => {
  if (!isSimulatedMarginProduct(product)) {
    throw new CreditSimulationBlockedError('PRODUCT_NOT_SUPPORTED', { product });
  }
  if (contact.deceasedAt) {
    throw new CreditSimulationBlockedError('CONTACT_DECEASED');
  }
  if (vinculo.suppressedAt) {
    // Óbito informado só no vínculo conta como óbito; os demais motivos, como "não contatar".
    throw new CreditSimulationBlockedError(vinculo.suppressionReason === 'DECEASED' ? 'CONTACT_DECEASED' : 'VINCULO_SUPPRESSED', {
      reason: vinculo.suppressionReason ?? null,
    });
  }
  const margin = margins.find((candidate) => candidate.product === product) ?? null;
  const available = margin?.availableCents ?? null;
  if (!margin || margin.availability !== 'AVAILABLE' || typeof available !== 'number' || !Number.isInteger(available) || available < 1) {
    throw new CreditSimulationBlockedError('MARGIN_UNAVAILABLE', { product, availability: margin?.availability ?? null });
  }
  if (installmentCents > available) {
    throw new CreditSimulationBlockedError('INSTALLMENT_ABOVE_MARGIN', { installmentCents, marginAvailableCents: available });
  }
  return {
    product,
    marginAvailableCents: available,
    marginObservedAt: margin.observedAt,
    marginStale: isMarginReadingStale(margin.observedAt, now),
  };
};

export type CreateCreditSimulationInput = {
  tenantId: string;
  contactId: string;
  /** Id do vínculo no LeadEngine (o `id` de GET .../vinculos). */
  vinculoId: string;
  product: string;
  installmentCents: number;
  termMonths: number;
  /** Taxa digitada pelo atendente. Com `rateTableId`, serve só de conferência (precisa ser a taxa atual da tabela). */
  monthlyRateBps?: number | null;
  rateTableId?: string | null;
  /** Banco informado à mão (só sem tabela; com tabela vale o banco dela). */
  bank?: string | null;
  author: { id: string; name: string };
  now?: Date;
};

export type CreateCreditSimulationResult = { status: 'created'; simulation: CreditSimulation } | { status: 'not_found'; resource: 'Contact' | 'ContactVinculo' };

const cleanText = (value: string | null | undefined, max: number): string | null => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed.slice(0, max) : null;
};

export const createCreditSimulation = async (input: CreateCreditSimulationInput): Promise<CreateCreditSimulationResult> => {
  const { tenantId, contactId, vinculoId, installmentCents, termMonths } = input;
  const now = input.now ?? new Date();

  return prisma.$transaction(async (tx) => {
    const contact = await tx.contact.findFirst({ where: { id: contactId, tenantId }, select: { id: true, deceasedAt: true } });
    if (!contact) {
      return { status: 'not_found', resource: 'Contact' };
    }
    const vinculo = await tx.contactVinculo.findFirst({
      where: { id: vinculoId, tenantId, contactId: contact.id },
      include: { margins: true },
    });
    if (!vinculo) {
      return { status: 'not_found', resource: 'ContactVinculo' };
    }

    const basis = resolveSimulationBasis({
      product: input.product,
      installmentCents,
      contact,
      vinculo,
      margins: vinculo.margins,
      now,
    });

    let monthlyRateBps = input.monthlyRateBps ?? null;
    let rateTable: { id: string; name: string } | null = null;
    let bank = cleanText(input.bank, 120);
    if (input.rateTableId) {
      const table = await tx.creditRateTable.findFirst({ where: { id: input.rateTableId, tenantId } });
      if (!table) {
        throw new CreditSimulationBlockedError('RATE_TABLE_NOT_FOUND', { rateTableId: input.rateTableId });
      }
      if (!table.isActive) {
        throw new CreditSimulationBlockedError('RATE_TABLE_INACTIVE', { rateTableId: table.id });
      }
      if (termMonths < table.minTermMonths || termMonths > table.maxTermMonths) {
        throw new CreditSimulationBlockedError('TERM_OUTSIDE_RATE_TABLE', {
          termMonths,
          minTermMonths: table.minTermMonths,
          maxTermMonths: table.maxTermMonths,
        });
      }
      // O atendente viu um resultado calculado com uma taxa: se a tabela mudou nesse meio-tempo, não grava outro.
      if (monthlyRateBps !== null && monthlyRateBps !== table.monthlyRateBps) {
        throw new CreditSimulationBlockedError('RATE_TABLE_CHANGED', { monthlyRateBps: table.monthlyRateBps });
      }
      monthlyRateBps = table.monthlyRateBps;
      rateTable = { id: table.id, name: table.name };
      bank = cleanText(table.bank, 120);
    }
    if (monthlyRateBps === null) {
      throw new CreditSimulationBlockedError('RATE_REQUIRED');
    }

    const result = simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps });
    // O lead é único por contato no tenant: a simulação fica ligada a ele quando existe.
    const lead = await tx.lead.findFirst({ where: { tenantId, contactId: contact.id }, select: { id: true } });

    const simulation = await tx.creditSimulation.create({
      data: {
        tenantId,
        contactId: contact.id,
        vinculoId: vinculo.id,
        leadId: lead?.id ?? null,
        product: basis.product,
        installmentCents: result.installmentCents,
        termMonths: result.termMonths,
        monthlyRateBps: result.monthlyRateBps,
        releasedCents: result.releasedCents,
        totalPaidCents: result.totalPaidCents,
        totalInterestCents: result.totalInterestCents,
        marginAvailableCents: basis.marginAvailableCents,
        marginObservedAt: basis.marginObservedAt,
        marginStale: basis.marginStale,
        rateTableId: rateTable?.id ?? null,
        rateTableName: rateTable?.name ?? null,
        bank,
        createdById: input.author.id,
        createdByName: cleanText(input.author.name, 200) ?? 'Atendente',
        createdAt: now,
      },
    });

    // Por último na transação: retorno para o Margens, só com o vínculo simulado (falha não desfaz a simulação).
    await emitSimulationCreated(tx, {
      tenantId,
      contactId: contact.id,
      vinculo: { source: vinculo.source, externalId: vinculo.externalId },
      simulation: { ...simulation, product: basis.product },
      occurredAt: now,
    });

    return { status: 'created', simulation };
  });
};

export const DEFAULT_SIMULATION_PAGE = 50;
export const MAX_SIMULATION_PAGE = 100;

/** Simulações do contato (ou de um vínculo dele), da mais nova para a mais antiga. `null` = contato de outro tenant. */
export const listCreditSimulations = async ({
  tenantId,
  contactId,
  vinculoId,
  limit = DEFAULT_SIMULATION_PAGE,
}: {
  tenantId: string;
  contactId: string;
  vinculoId?: string | null;
  limit?: number;
}): Promise<CreditSimulation[] | null> => {
  const contact = await prisma.contact.findFirst({ where: { id: contactId, tenantId }, select: { id: true } });
  if (!contact) {
    return null;
  }
  return prisma.creditSimulation.findMany({
    where: { tenantId, contactId: contact.id, ...(vinculoId ? { vinculoId } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: Math.min(Math.max(1, limit), MAX_SIMULATION_PAGE),
  });
};

export const serializeCreditSimulation = (simulation: CreditSimulation) => ({
  id: simulation.id,
  contactId: simulation.contactId,
  vinculoId: simulation.vinculoId,
  leadId: simulation.leadId,
  product: simulation.product,
  installmentCents: simulation.installmentCents,
  termMonths: simulation.termMonths,
  monthlyRateBps: simulation.monthlyRateBps,
  releasedCents: simulation.releasedCents,
  totalPaidCents: simulation.totalPaidCents,
  totalInterestCents: simulation.totalInterestCents,
  /** A margem livre e a leitura usadas. `stale`: lida há mais de `staleAfterDays` dias quando a simulação foi feita. */
  margin: {
    availableCents: simulation.marginAvailableCents,
    observedAt: simulation.marginObservedAt.toISOString(),
    stale: simulation.marginStale,
    staleAfterDays: MARGIN_STALE_AFTER_DAYS,
  },
  rateTable: simulation.rateTableName ? { id: simulation.rateTableId, name: simulation.rateTableName } : null,
  bank: simulation.bank,
  createdBy: { id: simulation.createdById, name: simulation.createdByName },
  createdAt: simulation.createdAt.toISOString(),
});

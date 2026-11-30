import type { ContactVinculoMargin, CreditSimulation, Prisma } from '@prisma/client';
import {
  MARGIN_STALE_AFTER_DAYS,
  isMarginReadingStale,
  isSimulatedMarginProduct,
  simulatePayrollLoan,
  type SimulatedMarginProduct,
} from '../../lib/credit-simulation';

import { prisma } from '../../lib/prisma';
import { emitSimulationCreated } from '../integrations/margens/feedback-emitters';

import {
  BENEFIT_WITHDRAWAL_PRODUCT,
  calculateFatorcardReleasedCents,
  getFatorcardAgreementId,
  loadFatorcardCatalog,
  type BenefitMarginAvailability,
  type FatorcardCatalog,
  type FatorcardRequest,
} from './fatorcard-catalog';
import { CreditSimulationBlockedError } from './simulation-blocks';

export { CreditSimulationBlockedError, isCreditSimulationBlockedError, type CreditSimulationBlockCode } from './simulation-blocks';

type MarginReading = Pick<ContactVinculoMargin, 'product' | 'availableCents' | 'availability' | 'observedAt'>;
type BenefitMarginReading = MarginReading & Pick<ContactVinculoMargin, 'sourceOrigin'>;

export type SimulationMarginBasis = {
  product: SimulatedMarginProduct;
  marginAvailableCents: number;
  marginObservedAt: Date;
  marginStale: boolean;
};

type ContactState = { deceasedAt: Date | null };
type VinculoSuppression = { suppressedAt: Date | null; suppressionReason?: string | null };
type BenefitVinculo = VinculoSuppression & { source: string; convenioId: string; orgSeen: string; margins: readonly BenefitMarginReading[] };

const assertVinculoCanSimulate = (contact: ContactState, vinculo: VinculoSuppression): void => {
  if (contact.deceasedAt) throw new CreditSimulationBlockedError('CONTACT_DECEASED');
  if (vinculo.suppressedAt) {
    throw new CreditSimulationBlockedError(vinculo.suppressionReason === 'DECEASED' ? 'CONTACT_DECEASED' : 'VINCULO_SUPPRESSED', {
      reason: vinculo.suppressionReason ?? null,
    });
  }
};

const resolveMargin = (
  product: string,
  margin: MarginReading | undefined,
  installmentCents: number,
  now: Date,
  allowBlocked = false,
) => {
  const available = margin?.availableCents;
  const availability = margin?.availability;
  const eligible = availability === 'AVAILABLE' || (allowBlocked && availability === 'BLOCKED');
  if (!margin || !eligible || typeof available !== 'number' || !Number.isSafeInteger(available) || available < 1) {
    throw new CreditSimulationBlockedError('MARGIN_UNAVAILABLE', { product, availability: availability ?? null });
  }
  if (installmentCents > available) {
    throw new CreditSimulationBlockedError(
      availability === 'BLOCKED' ? 'INSTALLMENT_ABOVE_BLOCKED_MARGIN' : 'INSTALLMENT_ABOVE_MARGIN',
      { installmentCents, marginAvailableCents: available },
    );
  }
  return {
    marginAvailableCents: available,
    marginObservedAt: margin.observedAt,
    marginStale: isMarginReadingStale(margin.observedAt, now),
    marginAvailability: availability === 'BLOCKED' ? 'BLOCKED' as const : 'AVAILABLE' as const,
  };
};

/** Regras do empréstimo Price mantidas para as simulações existentes. */
export const resolveSimulationBasis = ({
  product, installmentCents, contact, vinculo, margins, now,
}: {
  product: string;
  installmentCents: number;
  contact: ContactState;
  vinculo: VinculoSuppression;
  margins: readonly MarginReading[];
  now: Date;
}): SimulationMarginBasis => {
  if (!isSimulatedMarginProduct(product)) {
    throw new CreditSimulationBlockedError('PRODUCT_NOT_SUPPORTED', { product });
  }
  assertVinculoCanSimulate(contact, vinculo);
  const margin = resolveMargin(product, margins.find((candidate) => candidate.product === product), installmentCents, now);
  return {
    product,
    marginAvailableCents: margin.marginAvailableCents,
    marginObservedAt: margin.marginObservedAt,
    marginStale: margin.marginStale,
  };
};

export const resolveBenefitSimulationBasis = (contact: ContactState, vinculo: BenefitVinculo, now: Date, installmentCents = 0) => {
  assertVinculoCanSimulate(contact, vinculo);
  const agreementId = getFatorcardAgreementId(vinculo);
  if (!agreementId) throw new CreditSimulationBlockedError('NO_BENEFIT_VINCULO');

  // O produto explícito prevalece, inclusive quando a nova leitura é indisponível.
  // O Consignet rotulava o saque de Maringá como cartão genérico nos registros anteriores.
  const normalizedOrg = vinculo.orgSeen.normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const maringaConsignet = agreementId === 'PREF_MARINGA' && normalizedOrg === 'pref maringa pr';
  const reading = vinculo.margins.find(({ product }) => product === BENEFIT_WITHDRAWAL_PRODUCT)
    ?? (maringaConsignet
      ? vinculo.margins.find(({ product, sourceOrigin }) => product === 'CREDIT_CARD' && sourceOrigin === 'https://www.www1.consignet.com.br')
      : undefined);
  return {
    agreementId,
    originalMarginProduct: reading?.product ?? BENEFIT_WITHDRAWAL_PRODUCT,
    ...resolveMargin(BENEFIT_WITHDRAWAL_PRODUCT, reading, installmentCents, now, true),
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
  fatorcard?: FatorcardRequest;
  author: { id: string; name: string };
  now?: Date;
};

export type CreateCreditSimulationResult = { status: 'created'; simulation: CreditSimulation } | { status: 'not_found'; resource: 'Contact' | 'ContactVinculo' };

const cleanText = (value: string | null | undefined, max: number): string | null => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed.slice(0, max) : null;
};

type SimulationContext = Pick<Prisma.TransactionClient, 'contact' | 'contactVinculo'>;
type SimulationIds = Pick<CreateCreditSimulationInput, 'tenantId' | 'contactId' | 'vinculoId'>;

const loadSimulationContext = async (db: SimulationContext, { tenantId, contactId, vinculoId }: SimulationIds) => {
  const contact = await db.contact.findFirst({ where: { id: contactId, tenantId }, select: { id: true, deceasedAt: true } });
  if (!contact) return { status: 'not_found', resource: 'Contact' } as const;

  const vinculo = await db.contactVinculo.findFirst({
    where: { id: vinculoId, tenantId, contactId: contact.id },
    include: { margins: { where: { tenantId } } },
  });
  if (!vinculo) return { status: 'not_found', resource: 'ContactVinculo' } as const;
  return { status: 'ok', contact, vinculo } as const;
};

const serializeMarginBasis = (
  basis: Pick<SimulationMarginBasis, 'marginAvailableCents' | 'marginObservedAt' | 'marginStale'>,
  availability?: BenefitMarginAvailability,
) => ({
  availableCents: basis.marginAvailableCents,
  observedAt: basis.marginObservedAt.toISOString(),
  stale: basis.marginStale,
  staleAfterDays: MARGIN_STALE_AFTER_DAYS,
  ...(availability ? { availability } : {}),
});

export const getFatorcardSimulationOptions = async (ids: SimulationIds, now = new Date()) => {
  const context = await loadSimulationContext(prisma, ids);
  if (context.status === 'not_found') return context;
  const basis = resolveBenefitSimulationBasis(context.contact, context.vinculo, now);
  const catalog = await loadFatorcardCatalog(now);
  const options = catalog.options.filter(({ agreementId }) => agreementId === basis.agreementId);
  if (!options.length) throw new CreditSimulationBlockedError('NO_ACTIVE_TABLE');
  return {
    status: 'ok',
    data: {
      ...catalog,
      product: BENEFIT_WITHDRAWAL_PRODUCT,
      margin: serializeMarginBasis(basis, basis.marginAvailability),
      options,
    },
  } as const;
};

const resolvePayrollPricing = async (tx: Prisma.TransactionClient, input: CreateCreditSimulationInput) => {
  const { tenantId, installmentCents, termMonths } = input;
  let monthlyRateBps = input.monthlyRateBps ?? null;
  let rateTableId: string | null = null;
  let rateTableName: string | null = null;
  let bank = cleanText(input.bank, 120);
  if (input.rateTableId) {
    const table = await tx.creditRateTable.findFirst({ where: { id: input.rateTableId, tenantId } });
    if (!table) throw new CreditSimulationBlockedError('RATE_TABLE_NOT_FOUND', { rateTableId: input.rateTableId });
    if (!table.isActive) throw new CreditSimulationBlockedError('RATE_TABLE_INACTIVE', { rateTableId: table.id });
    if (termMonths < table.minTermMonths || termMonths > table.maxTermMonths) {
      throw new CreditSimulationBlockedError('TERM_OUTSIDE_RATE_TABLE', {
        termMonths,
        minTermMonths: table.minTermMonths,
        maxTermMonths: table.maxTermMonths,
      });
    }
    if (monthlyRateBps !== null && monthlyRateBps !== table.monthlyRateBps) {
      throw new CreditSimulationBlockedError('RATE_TABLE_CHANGED', { monthlyRateBps: table.monthlyRateBps });
    }
    monthlyRateBps = table.monthlyRateBps;
    rateTableId = table.id;
    rateTableName = table.name;
    bank = cleanText(table.bank, 120);
  }
  if (monthlyRateBps === null) throw new CreditSimulationBlockedError('RATE_REQUIRED');
  return {
    ...simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps }),
    rateTableId,
    rateTableName,
    bank,
  };
};

const resolveFatorcardPricing = (
  input: CreateCreditSimulationInput,
  selection: FatorcardRequest,
  catalog: FatorcardCatalog,
  basis: ReturnType<typeof resolveBenefitSimulationBasis>,
) => {
  if (catalog.catalogVersion !== selection.catalogVersion || catalog.simulationDate !== selection.simulationDate) {
    throw new CreditSimulationBlockedError('FATORCARD_CATALOG_CHANGED', {
      catalogVersion: catalog.catalogVersion,
      simulationDate: catalog.simulationDate,
    });
  }
  const option = catalog.options.find(({ id }) => id === selection.optionId);
  if (!option || option.agreementId !== basis.agreementId || option.termMonths !== input.termMonths) {
    throw new CreditSimulationBlockedError('FATORCARD_OPTION_INVALID');
  }
  if (selection.marginAvailability && selection.marginAvailability !== basis.marginAvailability) {
    throw new CreditSimulationBlockedError('MARGIN_CHANGED', { availability: basis.marginAvailability });
  }
  const releasedCents = calculateFatorcardReleasedCents(input.installmentCents, option);
  if (releasedCents < option.minimumReleasedCents) {
    throw new CreditSimulationBlockedError('BELOW_MINIMUM', { minimumReleasedCents: option.minimumReleasedCents, releasedCents });
  }
  const { id: optionId, ...conditions } = option;
  return {
    installmentCents: input.installmentCents,
    termMonths: option.termMonths,
    // A coluna legada usa pontos-base inteiros. O snapshot mantém a taxa exata do catálogo.
    monthlyRateBps: Math.round(option.monthlyRateBps),
    releasedCents,
    totalPaidCents: input.installmentCents * option.termMonths,
    totalInterestCents: null,
    rateTableId: null,
    rateTableName: option.table,
    bank: 'Fatorcard',
    marginAvailability: basis.marginAvailability,
    fatorcard: {
      ...conditions,
      optionId,
      catalogVersion: catalog.catalogVersion,
      calculationVersion: catalog.calculationVersion,
      simulationDate: catalog.simulationDate,
      marginProduct: basis.originalMarginProduct,
    },
  };
};

export const createCreditSimulation = async (input: CreateCreditSimulationInput): Promise<CreateCreditSimulationResult> => {
  const { tenantId, installmentCents, product, fatorcard } = input;
  const now = input.now ?? new Date();
  const benefit = product === BENEFIT_WITHDRAWAL_PRODUCT;
  let catalog: FatorcardCatalog | null = null;

  if (benefit && fatorcard) {
    // Consulta sem transação aberta durante o HTTP, depois de conferir o acesso e a margem.
    const context = await loadSimulationContext(prisma, input);
    if (context.status === 'not_found') return context;
    resolveBenefitSimulationBasis(context.contact, context.vinculo, now, installmentCents);
    if (input.monthlyRateBps != null || input.rateTableId != null || input.bank != null) {
      throw new CreditSimulationBlockedError('FATORCARD_OPTION_INVALID');
    }
    catalog = await loadFatorcardCatalog(now);
  } else if (fatorcard) {
    throw new CreditSimulationBlockedError('FATORCARD_OPTION_INVALID');
  }

  return prisma.$transaction(async (tx) => {
    const context = await loadSimulationContext(tx, input);
    if (context.status === 'not_found') return context;
    const { contact, vinculo } = context;
    if (benefit && !fatorcard && getFatorcardAgreementId(vinculo)) {
      throw new CreditSimulationBlockedError('FATORCARD_SELECTION_REQUIRED');
    }

    // Recarrega os dados após o catálogo para usar a leitura de margem vigente na gravação.
    const benefitBasis = catalog ? resolveBenefitSimulationBasis(contact, vinculo, now, installmentCents) : null;
    const basis = benefitBasis ?? resolveSimulationBasis({ product, installmentCents, contact, vinculo, margins: vinculo.margins, now });
    const pricing = catalog && fatorcard && benefitBasis
      ? resolveFatorcardPricing(input, fatorcard, catalog, benefitBasis)
      : await resolvePayrollPricing(tx, input);

    const lead = await tx.lead.findFirst({ where: { tenantId, contactId: contact.id }, select: { id: true } });
    const simulation = await tx.creditSimulation.create({
      data: {
        tenantId,
        contactId: contact.id,
        vinculoId: vinculo.id,
        leadId: lead?.id ?? null,
        product,
        ...pricing,
        marginAvailableCents: basis.marginAvailableCents,
        marginObservedAt: basis.marginObservedAt,
        marginStale: basis.marginStale,
        createdById: input.author.id,
        createdByName: cleanText(input.author.name, 200) ?? 'Atendente',
        createdAt: now,
      },
    });

    await emitSimulationCreated(tx, {
      tenantId,
      contactId: contact.id,
      vinculo: { source: vinculo.source, externalId: vinculo.externalId },
      simulation: {
        ...simulation,
        product: benefitBasis ? BENEFIT_WITHDRAWAL_PRODUCT : 'PAYROLL_LOAN',
        ...(benefitBasis ? { marginAvailability: benefitBasis.marginAvailability } : {}),
      },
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

const publishedMonthlyRateBps = (simulation: CreditSimulation): number => {
  const snapshot = simulation.fatorcard;
  return snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && typeof snapshot.monthlyRateBps === 'number'
    ? snapshot.monthlyRateBps
    : simulation.monthlyRateBps;
};

export const serializeCreditSimulation = (simulation: CreditSimulation) => ({
  id: simulation.id,
  contactId: simulation.contactId,
  vinculoId: simulation.vinculoId,
  leadId: simulation.leadId,
  product: simulation.product,
  installmentCents: simulation.installmentCents,
  termMonths: simulation.termMonths,
  monthlyRateBps: publishedMonthlyRateBps(simulation),
  releasedCents: simulation.releasedCents,
  totalPaidCents: simulation.totalPaidCents,
  totalInterestCents: simulation.totalInterestCents,
  ...(simulation.fatorcard ? {
    fatorcard: simulation.fatorcard,
    totalCostCents: simulation.totalPaidCents - simulation.releasedCents,
  } : {}),
  margin: serializeMarginBasis(simulation, simulation.fatorcard
    ? simulation.marginAvailability === 'BLOCKED' ? 'BLOCKED' : 'AVAILABLE'
    : undefined),
  rateTable: simulation.rateTableName ? { id: simulation.rateTableId, name: simulation.rateTableName } : null,
  bank: simulation.bank,
  createdBy: { id: simulation.createdById, name: simulation.createdByName },
  createdAt: simulation.createdAt.toISOString(),
});

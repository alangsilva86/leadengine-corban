import type { Prisma } from '@prisma/client';

import { CREDIT_SIMULATION_LIMITS } from '../../lib/credit-simulation';
import { prisma } from '../../lib/prisma';
import { resolveBenefitSimulationBasis } from './credit-simulations';
import {
  AGREEMENT_KEYS,
  BENEFIT_WITHDRAWAL_PRODUCT,
  calculateFatorcardReleasedCents,
  loadFatorcardCatalog,
  type FatorcardOption,
} from './fatorcard-catalog';
import { isCreditSimulationBlockedError } from './simulation-blocks';

const PAGE_SIZE = 500;
const EXCLUSION_RANK = [
  'NO_BENEFIT_VINCULO',
  'MARGIN_UNAVAILABLE',
  'NO_ACTIVE_TABLE',
  'BELOW_MINIMUM',
  'VINCULO_SUPPRESSED',
  'CONTACT_DECEASED',
] as const;
type Exclusion = (typeof EXCLUSION_RANK)[number];

const emptyGroup = () => ({ simulatedLeads: 0, marginCents: 0, releasedCents: 0, staleLeads: 0 });
const emptyGroups = () => ({ available: emptyGroup(), blocked: emptyGroup() });
type PotentialGroups = ReturnType<typeof emptyGroups>;
type AgreementPotential = {
  agreementId: FatorcardOption['agreementId'];
  agreementName: string;
  groups: PotentialGroups;
};

const leadSelection = (tenantId: string) => ({
  id: true,
  contact: {
    select: {
      tenantId: true,
      deceasedAt: true,
      vinculos: {
        where: { tenantId, source: 'margens', convenioId: { in: AGREEMENT_KEYS } },
        select: {
          id: true,
          convenioId: true,
          orgSeen: true,
          source: true,
          suppressedAt: true,
          suppressionReason: true,
          margins: {
            where: { tenantId, product: { in: [BENEFIT_WITHDRAWAL_PRODUCT, 'CREDIT_CARD'] } },
            select: { product: true, availableCents: true, availability: true, observedAt: true, sourceOrigin: true },
          },
        },
      },
    },
  },
}) satisfies Prisma.LeadSelect;

type PotentialLead = Prisma.LeadGetPayload<{ select: ReturnType<typeof leadSelection> }>;
type Potential = {
  option: FatorcardOption;
  vinculoId: string;
  available: boolean;
  stale: boolean;
  installmentCents: number;
  releasedCents: number;
};

const comparePotential = (first: Potential, second: Potential): number =>
  Number(second.available) - Number(first.available)
  || second.releasedCents - first.releasedCents
  || first.vinculoId.localeCompare(second.vinculoId)
  || first.option.id.localeCompare(second.option.id);

const choosePotential = (
  { contact }: PotentialLead,
  optionsByAgreement: ReadonlyMap<FatorcardOption['agreementId'], FatorcardOption[]>,
  now: Date,
): Potential | Exclusion => {
  if (contact.deceasedAt) return 'CONTACT_DECEASED';

  let best: Potential | undefined;
  let exclusion: Exclusion = 'NO_BENEFIT_VINCULO';
  const recordExclusion = (reason: Exclusion) => {
    if (EXCLUSION_RANK.indexOf(reason) > EXCLUSION_RANK.indexOf(exclusion)) exclusion = reason;
  };

  for (const vinculo of contact.vinculos) {
    try {
      const basis = resolveBenefitSimulationBasis(contact, vinculo, now);
      const options = optionsByAgreement.get(basis.agreementId);
      if (!options?.length) {
        recordExclusion('NO_ACTIVE_TABLE');
        continue;
      }
      const installmentCents = Math.min(basis.marginAvailableCents, CREDIT_SIMULATION_LIMITS.maxInstallmentCents);
      for (const option of options) {
        const releasedCents = calculateFatorcardReleasedCents(installmentCents, option);
        if (releasedCents < option.minimumReleasedCents) {
          recordExclusion('BELOW_MINIMUM');
          continue;
        }
        const candidate = {
          option,
          vinculoId: vinculo.id,
          available: basis.marginAvailability === 'AVAILABLE',
          stale: basis.marginStale,
          installmentCents,
          releasedCents,
        };
        if (!best || comparePotential(candidate, best) < 0) best = candidate;
      }
    } catch (error) {
      if (!isCreditSimulationBlockedError(error)) throw error;
      recordExclusion(error.code as Exclusion);
    }
  }
  return best ?? exclusion;
};

const addPotential = (groups: PotentialGroups, potential: Potential): void => {
  const group = potential.available ? groups.available : groups.blocked;
  group.simulatedLeads += 1;
  group.marginCents += potential.installmentCents;
  group.releasedCents += potential.releasedCents;
  if (potential.stale) group.staleLeads += 1;
};

const summarize = (groups: PotentialGroups) => ({
  simulatedLeads: groups.available.simulatedLeads + groups.blocked.simulatedLeads,
  staleLeads: groups.available.staleLeads + groups.blocked.staleLeads,
  marginAvailableCents: groups.available.marginCents,
  releasedCents: groups.available.releasedCents,
  groups,
});

export const getFatorcardPotential = async ({ tenantId, termMonths, table, now = new Date() }: {
  tenantId: string;
  termMonths: number;
  table: string;
  now?: Date;
}) => {
  const catalog = await loadFatorcardCatalog(now);
  const groups = emptyGroups();
  const perAgreement = new Map<FatorcardOption['agreementId'], AgreementPotential>();
  const usedTable = table.toLocaleLowerCase('pt-BR');
  const optionsByAgreement = new Map<FatorcardOption['agreementId'], FatorcardOption[]>();
  for (const option of catalog.options) {
    if (option.termMonths !== termMonths || option.table.toLocaleLowerCase('pt-BR') !== usedTable) continue;
    const options = optionsByAgreement.get(option.agreementId) ?? [];
    options.push(option);
    optionsByAgreement.set(option.agreementId, options);
  }

  const exclusions: Record<Exclusion, number> = {
    NO_BENEFIT_VINCULO: 0,
    CONTACT_DECEASED: 0,
    VINCULO_SUPPRESSED: 0,
    MARGIN_UNAVAILABLE: 0,
    NO_ACTIVE_TABLE: 0,
    BELOW_MINIMUM: 0,
  };

  let totalLeads = 0;
  let afterId: string | undefined;
  const select = leadSelection(tenantId);
  // Uma página busca todos os vínculos e as leituras relevantes. O cursor percorre a carteira inteira.
  for (;;) {
    const page: PotentialLead[] = await prisma.lead.findMany({
      where: { tenantId, contact: { tenantId }, ...(afterId ? { id: { gt: afterId } } : {}) },
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
      select,
    });
    for (const lead of page) {
      totalLeads += 1;
      const potential = choosePotential(lead, optionsByAgreement, now);
      if (typeof potential === 'string') {
        exclusions[potential] += 1;
        continue;
      }
      const { agreementId, agreementName } = potential.option;
      const summary = perAgreement.get(agreementId) ?? { agreementId, agreementName, groups: emptyGroups() };
      addPotential(groups, potential);
      addPotential(summary.groups, potential);
      perAgreement.set(agreementId, summary);
    }
    if (page.length < PAGE_SIZE) break;
    afterId = page[PAGE_SIZE - 1]!.id;
  }

  return {
    product: BENEFIT_WITHDRAWAL_PRODUCT,
    catalogVersion: catalog.catalogVersion,
    calculationVersion: catalog.calculationVersion,
    simulationDate: catalog.simulationDate,
    termMonths,
    table,
    tables: [...new Set(catalog.options.map(({ table: name }) => name))].sort((a, b) => a.localeCompare(b, 'pt-BR')),
    terms: [...new Set(catalog.options.map((option) => option.termMonths))].sort((a, b) => a - b),
    totalLeads,
    excludedLeads: totalLeads - groups.available.simulatedLeads - groups.blocked.simulatedLeads,
    exclusions,
    ...summarize(groups),
    agreements: [...perAgreement.values()]
      .sort((a, b) => a.agreementName.localeCompare(b.agreementName, 'pt-BR'))
      .map(({ agreementId, agreementName, groups: agreementGroups }) => ({ agreementId, agreementName, ...summarize(agreementGroups) })),
  };
};

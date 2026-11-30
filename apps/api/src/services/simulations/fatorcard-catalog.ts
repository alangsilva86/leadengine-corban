import { z } from 'zod';

import { CREDIT_SIMULATION_LIMITS } from '../../lib/credit-simulation';
import { CreditSimulationBlockedError } from './simulation-blocks';

export const BENEFIT_WITHDRAWAL_PRODUCT = 'BENEFIT_WITHDRAWAL' as const;
const AGREEMENTS = {
  'maringa-prefeitura': 'PREF_MARINGA',
  'goiania-prefeitura': 'PREF_GOIANIA',
} as const;
const AGREEMENT_KEYS = Object.keys(AGREEMENTS) as Array<keyof typeof AGREEMENTS>;
export { AGREEMENT_KEYS };

export const getFatorcardAgreementId = (vinculo: { source: string; convenioId: string }) =>
  vinculo.source === 'margens' && Object.hasOwn(AGREEMENTS, vinculo.convenioId)
    ? AGREEMENTS[vinculo.convenioId as keyof typeof AGREEMENTS]
    : null;

export const FATORCARD_BENEFIT_TERMS = [24, 36, 48, 60, 72] as const;
const DEFAULT_CATALOG_URL = 'https://web-production-2450.up.railway.app';
const FATORCARD_PATH = '/api/public/benefit-simulation-rates';
const TIMEOUT_MS = 6_000;
const BRAZIL_DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });

export const FATORCARD_BENEFIT_DISCLAIMER =
  'Estimativa de saque do cartão benefício pelo coeficiente diário da Fatorcard. A contratação depende das regras do convênio e da validação da margem. Margem bloqueada indica potencial condicionado à liberação.';

const date = z.iso.date();
const optionSchema = z.object({
  id: z.string().min(1).max(256),
  agreementId: z.enum(['PREF_MARINGA', 'PREF_GOIANIA']),
  agreementName: z.string().min(1).max(200),
  table: z.string().min(1).max(120),
  monthlyRateBps: z.number().finite().min(CREDIT_SIMULATION_LIMITS.minMonthlyRateBps).max(CREDIT_SIMULATION_LIMITS.maxMonthlyRateBps),
  termMonths: z.literal(FATORCARD_BENEFIT_TERMS),
  coefficient: z.number().finite().positive(),
  firstDueDate: date,
  validFrom: date,
  validTo: date,
  minimumReleasedCents: z.number().int().positive().max(2_147_483_647),
});

const catalogSchema = z.object({
  source: z.literal('database'),
  catalogVersion: z.number().int().positive(),
  calculationVersion: z.literal('fatorcard-benefit-v1'),
  simulationDate: date,
  options: z.array(optionSchema).max(2_000),
});

export type FatorcardCatalog = z.infer<typeof catalogSchema>;
export type FatorcardOption = z.infer<typeof optionSchema>;
export type BenefitMarginAvailability = 'AVAILABLE' | 'BLOCKED';

export const fatorcardRequestSchema = z.object({
  optionId: z.string().trim().min(1).max(256),
  catalogVersion: z.number().int().positive(),
  simulationDate: date,
  marginAvailability: z.enum(['AVAILABLE', 'BLOCKED']).optional(),
}).strict();

export type FatorcardRequest = z.infer<typeof fatorcardRequestSchema>;

export const fatorcardSimulationDate = (now: Date): string => BRAZIL_DATE.format(now);

/** Apenas o catálogo público recebe a data, sem dados de clientes ou vínculos. */
export const loadFatorcardCatalog = async (now: Date): Promise<FatorcardCatalog> => {
  const simulationDate = fatorcardSimulationDate(now);
  try {
    const origin = new URL(process.env.FATORCARD_CATALOG_URL?.trim() || DEFAULT_CATALOG_URL);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) {
      throw new Error('Origem do catálogo inválida.');
    }
    const url = new URL(FATORCARD_PATH, origin);
    url.searchParams.set('date', simulationDate);
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('Catálogo indisponível.');

    const catalog = catalogSchema.parse(await response.json());
    const activeAndCoherent = catalog.options.every((option) =>
      option.validFrom <= simulationDate && option.validTo >= simulationDate &&
      option.firstDueDate > simulationDate && option.coefficient >= 1 / option.termMonths,
    );
    if (catalog.simulationDate !== simulationDate || !activeAndCoherent || new Set(catalog.options.map(({ id }) => id)).size !== catalog.options.length) {
      throw new Error('Publicação inconsistente.');
    }
    return catalog;
  } catch {
    throw new CreditSimulationBlockedError('FATORCARD_CATALOG_UNAVAILABLE');
  }
};

export const calculateFatorcardReleasedCents = (installmentCents: number, option: FatorcardOption): number =>
  Math.round(installmentCents / option.coefficient);

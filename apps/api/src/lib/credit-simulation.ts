/**
 * Ponto de importação da simulação de crédito na API.
 *
 * O cálculo (Tabela Price), os limites e o texto do que a simulação não inclui vivem em `@ticketz/contracts`
 * (packages/contracts/src/credit-simulation.ts) e são compartilhados com o frontend. Os valores chegam por
 * `lib/lead-stages.ts`, o único arquivo da API que importa valores daquele pacote (o motivo está no topo dele).
 */
export {
  CREDIT_SIMULATION_DISCLAIMER,
  CREDIT_SIMULATION_LIMITS,
  MARGIN_STALE_AFTER_DAYS,
  SIMULATED_MARGIN_PRODUCTS,
  isMarginReadingStale,
  isSimulatedMarginProduct,
  simulatePayrollLoan,
  type SimulatedMarginProduct,
} from './lead-stages';

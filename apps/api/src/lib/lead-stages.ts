/**
 * Ponto único de importação do funil do lead na API.
 *
 * A definição canônica (ids, rótulos, regras de transição e mapeamentos legados) vive em
 * `@ticketz/contracts` (packages/contracts/src/lead-stages.ts) e é compartilhada com o frontend. Os motivos de
 * perda (packages/contracts/src/loss-reasons.ts) saem pelo mesmo ponto, assim como o cálculo da simulação de crédito
 * (packages/contracts/src/credit-simulation.ts), que a API consome por `lib/credit-simulation.ts`.
 *
 * Por que um ponto único: a API compila como CommonJS (module Node16) e `@ticketz/contracts` é um pacote ESM, então o
 * `tsc` acusa TS1479 em cada declaração que importa VALORES dele (em tempo de execução funciona: o build empacota e
 * os testes passam). Concentrar essas importações aqui mantém o erro numa só declaração, já contada na linha de base
 * do ratchet. Importações só de tipos (`import type`) não sofrem disso e podem ir direto ao pacote.
 */
import {
  CREDIT_SIMULATION_DISCLAIMER,
  CREDIT_SIMULATION_LIMITS,
  MARGIN_STALE_AFTER_DAYS,
  SIMULATED_MARGIN_PRODUCTS,
  isMarginReadingStale,
  isSimulatedMarginProduct,
  simulatePayrollLoan,
  CLOSED_LEAD_STAGES,
  DEFAULT_LEAD_STAGE,
  LEAD_STAGES,
  LEAD_STAGE_DEFINITIONS,
  LEAD_STAGE_TO_LEGACY_LEAD_STATUS,
  LEGACY_LEAD_STATUS_TO_LEAD_STAGE,
  LOSS_REASON_CODES,
  LOSS_REASON_LABELS,
  canTransitionLeadStage,
  getLeadStageLabel,
  parseLeadStage,
  parseLossReason,
  toLeadStage,
} from '@ticketz/contracts';

export type LeadStage = (typeof LEAD_STAGES)[number];
export type LossReasonCode = (typeof LOSS_REASON_CODES)[number];

export {
  CLOSED_LEAD_STAGES,
  DEFAULT_LEAD_STAGE,
  LEAD_STAGES,
  LEAD_STAGE_DEFINITIONS,
  LEAD_STAGE_TO_LEGACY_LEAD_STATUS,
  LEGACY_LEAD_STATUS_TO_LEAD_STAGE,
  LOSS_REASON_CODES,
  LOSS_REASON_LABELS,
  canTransitionLeadStage,
  getLeadStageLabel,
  parseLeadStage,
  parseLossReason,
  toLeadStage,
};

/** Reexportado só para `lib/credit-simulation.ts` (ver o comentário do topo). */
export type SimulatedMarginProduct = (typeof SIMULATED_MARGIN_PRODUCTS)[number];

export {
  CREDIT_SIMULATION_DISCLAIMER,
  CREDIT_SIMULATION_LIMITS,
  MARGIN_STALE_AFTER_DAYS,
  SIMULATED_MARGIN_PRODUCTS,
  isMarginReadingStale,
  isSimulatedMarginProduct,
  simulatePayrollLoan,
};

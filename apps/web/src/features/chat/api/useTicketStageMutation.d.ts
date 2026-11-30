import type { UseMutationResult } from '@tanstack/react-query';
import type { LeadStage } from '@ticketz/contracts';

export interface TicketStageMutationVariables {
  ticketId: string;
  stage: LeadStage;
  /** Código do motivo de perda (só com `stage: 'perdido'`). */
  lossReason?: string | undefined;
}

export declare function useTicketStageMutation(): UseMutationResult<
  Record<string, unknown> | null,
  unknown,
  TicketStageMutationVariables,
  unknown
>;

export default useTicketStageMutation;

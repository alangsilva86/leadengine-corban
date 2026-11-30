import { useCallback, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiPatch } from '@/lib/api.js';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import type { LeadDetail, LeadSummary } from '../state/leads';
import {
  LEAD_STAGE_DEFINITIONS,
  getLeadStageTransitionBlockReason,
  normalizeLeadStage,
  type LeadStage,
} from '../utils/lead-stage';
import emitCrmTelemetry from '../utils/telemetry';
import type { LeadsPage } from './useCrmLeads';

type MoveLeadVariables = { leadId: string; stage: LeadStage; reason?: string | undefined; lossReason?: string | undefined };

type Snapshot = {
  leads: Array<[QueryKey, InfiniteData<LeadsPage> | undefined]>;
  lead: LeadDetail | undefined;
  leadId: string;
};

const LEADS_KEY = ['crm', 'leads'] as const;

const patchPages = (data: InfiniteData<LeadsPage> | undefined, leadId: string, patch: Partial<LeadSummary>) => {
  if (!data?.pages) return data;
  let changed = false;
  const pages = data.pages.map((page) => {
    if (!page.items.some((item) => item.id === leadId)) return page;
    changed = true;
    return { ...page, items: page.items.map((item) => (item.id === leadId ? { ...item, ...patch } : item)) };
  });
  return changed ? { ...data, pages } : data;
};

/** Aplica a nova etapa em todas as listas/detalhes em cache. Devolve o estado anterior para desfazer. */
const applyOptimisticStage = (client: QueryClient, leadId: string, stage: LeadStage): Snapshot => {
  const snapshot: Snapshot = {
    leads: client.getQueriesData<InfiniteData<LeadsPage>>({ queryKey: LEADS_KEY }),
    lead: client.getQueryData<LeadDetail>(['crm', 'lead', leadId]),
    leadId,
  };
  client.setQueriesData<InfiniteData<LeadsPage>>({ queryKey: LEADS_KEY }, (data) => patchPages(data, leadId, { stage }));
  client.setQueryData<LeadDetail>(['crm', 'lead', leadId], (current) => (current ? { ...current, stage } : current));
  return snapshot;
};

const restoreSnapshot = (client: QueryClient, snapshot: Snapshot) => {
  snapshot.leads.forEach(([key, data]) => client.setQueryData(key, data));
  client.setQueryData(['crm', 'lead', snapshot.leadId], snapshot.lead);
};

const requestStageChange = async ({ leadId, stage, reason, lossReason }: MoveLeadVariables) => {
  // `lossReason` é o código do motivo de perda (só em `perdido`); `reason` é a observação livre do atendente.
  const body = { stage, ...(reason ? { reason } : {}), ...(lossReason ? { lossReason } : {}) };
  const response = await apiPatch(`/api/crm/leads/${encodeURIComponent(leadId)}/stage`, body);
  const lead = (response?.data ?? null) as LeadSummary | null;
  return lead ? { ...lead, stage: normalizeLeadStage(lead.stage, stage) } : null;
};

type MoveOptions = {
  source?: 'kanban' | 'menu' | 'drawer' | undefined;
  reason?: string | undefined;
  /** Código do motivo de perda. Sem ele, mover para `perdido` abre o pedido de motivo antes de mudar a etapa. */
  lossReason?: string | undefined;
};

type MovableLead = Pick<LeadSummary, 'id' | 'name' | 'stage'>;

type PendingLoss = { lead: MovableLead; options: MoveOptions; resolve: (moved: boolean) => void };

/** O que o diálogo de motivo de perda precisa (ver `LeadLossReasonPrompt`). */
export type LossReasonPrompt = {
  open: boolean;
  leadName: string | null;
  onConfirm: (input: { lossReason: string; notes?: string | null | undefined }) => void;
  onCancel: () => void;
};

const LOST_STAGE: LeadStage = 'perdido';

/**
 * Muda a etapa do lead (PATCH /api/crm/leads/:id/stage) com atualização otimista:
 * o cartão muda de coluna na hora, volta se a API recusar e o motivo aparece num aviso.
 *
 * Mover para "Perdido" pede antes o motivo de perda (`lossReasonPrompt`, renderizado por quem usa o hook com
 * `LeadLossReasonPrompt`): o lead só muda de etapa depois da confirmação, já com o código do motivo.
 */
export const useMoveLeadStage = () => {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationKey: ['crm', 'lead-stage'],
    mutationFn: requestStageChange,
  });

  const pendingLossRef = useRef<PendingLoss | null>(null);
  const [pendingLossLead, setPendingLossLead] = useState<MovableLead | null>(null);

  const executeMove = useCallback(
    async (lead: MovableLead, target: LeadStage, options: MoveOptions = {}) => {
      const from = normalizeLeadStage(lead.stage);
      if (from === target) return false;

      const blocked = getLeadStageTransitionBlockReason(from, target);
      if (blocked) {
        toast.error('Não é possível mover este lead', { description: blocked });
        return false;
      }

      // Síncrono (sem esperar o cancelamento) para o cartão não "voltar" um quadro após soltar.
      const snapshot = applyOptimisticStage(client, lead.id, target);
      await client.cancelQueries({ queryKey: LEADS_KEY });
      applyOptimisticStage(client, lead.id, target);

      emitCrmTelemetry('crm.lead.move', { leadId: lead.id, fromStage: from, toStage: target, source: options.source ?? 'menu' });

      try {
        const updated = await mutation.mutateAsync({
          leadId: lead.id,
          stage: target,
          reason: options.reason,
          lossReason: target === LOST_STAGE ? options.lossReason : undefined,
        });
        if (updated) {
          client.setQueriesData<InfiniteData<LeadsPage>>({ queryKey: LEADS_KEY }, (data) =>
            patchPages(data, lead.id, {
              stage: updated.stage,
              ...(updated.lastActivityAt ? { lastActivityAt: updated.lastActivityAt } : {}),
            })
          );
        }
        return true;
      } catch (error) {
        restoreSnapshot(client, snapshot);
        toast.error(`Não foi possível mover ${lead.name || 'o lead'} para ${LEAD_STAGE_DEFINITIONS[target].label}`, {
          description: getFriendlyErrorMessage(error, 'Tente de novo em instantes.'),
        });
        return false;
      } finally {
        void client.invalidateQueries({ queryKey: LEADS_KEY });
        void client.invalidateQueries({ queryKey: ['crm', 'lead', lead.id] });
        void client.invalidateQueries({ queryKey: ['crm', 'metrics'] });
        void client.invalidateQueries({ queryKey: ['crm', 'aging'] });
        void client.invalidateQueries({ queryKey: ['crm', 'timeline'] });
        void client.invalidateQueries({ queryKey: ['crm', 'leads-index'] });
        // O Inbox mostra a mesma etapa: as conversas do contato precisam refletir a mudança.
        void client.invalidateQueries({ queryKey: ['chat', 'tickets'] });
        void client.invalidateQueries({ queryKey: ['contacts'] });
      }
    },
    [client, mutation]
  );

  const moveLead = useCallback(
    (lead: MovableLead, target: LeadStage, options: MoveOptions = {}): Promise<boolean> => {
      const from = normalizeLeadStage(lead.stage);
      const needsLossReason = target === LOST_STAGE && from !== target && !options.lossReason && !getLeadStageTransitionBlockReason(from, target);
      if (!needsLossReason) return executeMove(lead, target, options);
      // Um pedido por vez: se já havia outro aberto, ele é dado como cancelado.
      pendingLossRef.current?.resolve(false);
      return new Promise<boolean>((resolve) => {
        pendingLossRef.current = { lead, options, resolve };
        setPendingLossLead(lead);
      });
    },
    [executeMove]
  );

  const lossReasonPrompt = useMemo<LossReasonPrompt>(
    () => ({
      open: pendingLossLead !== null,
      leadName: pendingLossLead?.name ?? null,
      onConfirm: ({ lossReason, notes }) => {
        const pending = pendingLossRef.current;
        if (!pending || !lossReason) return;
        pendingLossRef.current = null;
        setPendingLossLead(null);
        const note = typeof notes === 'string' ? notes.trim() : '';
        void executeMove(pending.lead, LOST_STAGE, { ...pending.options, lossReason, reason: note || pending.options.reason }).then(pending.resolve);
      },
      onCancel: () => {
        const pending = pendingLossRef.current;
        pendingLossRef.current = null;
        setPendingLossLead(null);
        pending?.resolve(false);
      },
    }),
    [executeMove, pendingLossLead]
  );

  return {
    moveLead,
    lossReasonPrompt,
    isPending: mutation.isPending,
    pendingLeadId: mutation.isPending ? mutation.variables?.leadId ?? null : null,
  };
};

export default useMoveLeadStage;

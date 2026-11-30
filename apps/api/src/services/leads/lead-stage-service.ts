import type { Response } from 'express';
import type { Lead as PrismaLead, LeadActivity as PrismaLeadActivity, LeadStatus, Prisma } from '@prisma/client';
import {
  LEAD_STAGE_DEFINITIONS,
  LEAD_STAGE_TO_LEGACY_LEAD_STATUS,
  canTransitionLeadStage,
  getLeadStageLabel,
  parseLeadStage,
  parseLossReason,
  type LeadStage,
  type LossReasonCode,
} from '../../lib/lead-stages';
import { ConflictError, NotFoundError, ValidationError } from '@ticketz/core';
import { findTicketById } from '@ticketz/storage';
import { prisma } from '../../lib/prisma';
import { logger } from '../../config/logger';
import { emitToTenant } from '../../lib/socket-registry';
import { buildTicketRealtimeEnvelope, emitTicketRealtimeEnvelope } from '../tickets/shared/realtime';
import { resolveWhatsAppInstanceId } from '../tickets/shared/whatsapp';
import { emitLeadStageChanged, emitLossReasonRecorded } from '../integrations/margens/feedback-emitters';

/**
 * Caminho único de escrita da etapa do lead ("funil único do lead").
 *
 * O lead é o dono da etapa. CRM, Inbox e Oportunidades chamam `setLeadStage`, que em uma transação:
 *   1. valida a transição (`canTransitionLeadStage`);
 *   2. grava `lead.stage` e espelha `lead.status` (LEAD_STAGE_TO_LEGACY_LEAD_STATUS) para integrações;
 *   3. registra uma `LeadActivity` STATUS_CHANGED com from/to/motivo/origem;
 *   4. alinha a etapa de todos os tickets abertos (OPEN/PENDING/ASSIGNED) do contato;
 *   5. se o contato tem vínculo vindo do Margens, grava na fila de retorno `lead.stage_changed` (e `deal.won` /
 *      `contact.invalid_number` quando é o caso) — na mesma transação, sem nunca derrubá-la.
 * Depois do COMMIT emite `tickets.updated` para cada ticket alinhado e `leads.updated` para o tenant.
 */

export type LeadStageChangeSource = 'crm' | 'inbox' | 'opportunity';

/** Status de ticket considerados "abertos" — a etapa deles acompanha a do lead. */
export const OPEN_TICKET_STATUSES = ['OPEN', 'PENDING', 'ASSIGNED'] as const;

export interface SetLeadStageInput {
  tenantId: string;
  /** Lead alvo. Informe `leadId` ou `contactId`. */
  leadId?: string | null;
  /** Contato do lead (alternativa a `leadId`; o lead é único por contato no tenant). */
  contactId?: string | null;
  stage: LeadStage;
  actorId?: string | null;
  /** Texto livre do motivo/observação: vai para a atividade do lead. */
  reason?: string | null;
  /**
   * Motivo de perda (código do contrato ou o rótulo dele; ver `parseLossReason`). Só vale quando `stage` é
   * `perdido`: é o que fica em `Lead.lostReason`. Sem ele, tenta-se ler o código em `reason`; texto livre vira `outro`.
   */
  lossReason?: string | null;
  source: LeadStageChangeSource;
}

export interface SetLeadStageResult {
  lead: PrismaLead;
  previousStage: LeadStage;
  stage: LeadStage;
  /** `false` quando o lead já estava na etapa (nenhuma atividade é registrada). */
  changed: boolean;
  activity: PrismaLeadActivity | null;
  /** Tickets abertos do contato cuja etapa foi alinhada nesta chamada. */
  syncedTicketIds: string[];
}

export class InvalidLeadStageTransitionError extends ConflictError {
  public readonly from: LeadStage;
  public readonly to: LeadStage;

  constructor(from: LeadStage, to: LeadStage) {
    super(describeInvalidTransition(from, to), { code: 'INVALID_STAGE_TRANSITION', from, to });
    this.from = from;
    this.to = to;
  }
}

const STAGE_CONFLICT_MESSAGE = 'A etapa do lead mudou enquanto você editava. Atualize e tente novamente.';

/** Mudança concorrente: a etapa do lead mudou entre a leitura e a escrita. */
export class LeadStageConflictError extends ConflictError {
  constructor() {
    super(STAGE_CONFLICT_MESSAGE, { code: 'STAGE_CONFLICT' });
  }
}

const describeInvalidTransition = (from: LeadStage, to: LeadStage): string => {
  const toLabel = getLeadStageLabel(to);
  if (from === 'ganho') {
    return `Este lead já foi ganho e não pode ir para "${toLabel}".`;
  }
  if (from === 'perdido') {
    return `Lead perdido só volta ao funil pela etapa "${getLeadStageLabel('reciclar')}".`;
  }
  return `Não é possível mover o lead de "${getLeadStageLabel(from)}" para "${toLabel}".`;
};

const normalizeReason = (reason: string | null | undefined): string | null => {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : null;
};

/**
 * Código gravado em `Lead.lostReason`: o informado em `lossReason`; senão o que der para ler em `reason` (código,
 * rótulo ou "rótulo — observação"); senão `outro` quando há texto livre; sem nada, `null`.
 */
export const resolveLossReason = (lossReason: string | null | undefined, reason: string | null | undefined): LossReasonCode | null =>
  parseLossReason(lossReason) ?? parseLossReason(reason) ?? (normalizeReason(reason) ? 'outro' : null);

const buildLeadUpdate = (
  from: LeadStage,
  to: LeadStage,
  lossReason: LossReasonCode | null,
  now: Date
): Prisma.LeadUpdateManyMutationInput => {
  const data: Prisma.LeadUpdateManyMutationInput = {
    stage: to,
    status: LEAD_STAGE_TO_LEGACY_LEAD_STATUS[to] as LeadStatus,
  };

  if (to === 'ganho' || to === 'perdido') {
    data.actualCloseDate = now;
  } else if (LEAD_STAGE_DEFINITIONS[from].terminal) {
    // Reabertura (perdido → reciclar): o lead deixa de estar encerrado.
    data.actualCloseDate = null;
  }

  if (to === 'perdido') {
    // Sempre o código desta perda (ou nulo): o motivo de uma perda anterior não vale para a nova.
    data.lostReason = lossReason;
  }

  return data;
};

export const setLeadStage = async (input: SetLeadStageInput): Promise<SetLeadStageResult> => {
  const { tenantId, stage: to, source } = input;
  const leadId = input.leadId?.trim() || null;
  const contactId = input.contactId?.trim() || null;
  const actorId = input.actorId ?? null;
  const reason = normalizeReason(input.reason);
  const lossReason = to === 'perdido' ? resolveLossReason(input.lossReason, reason) : null;

  if (!leadId && !contactId) {
    throw new ValidationError('Informe o lead ou o contato para alterar a etapa.');
  }

  const result = await prisma.$transaction(async (tx) => {
    const lead = await tx.lead.findFirst({
      where: {
        tenantId,
        contact: { tenantId },
        ...(leadId ? { id: leadId } : {}),
        ...(contactId ? { contactId } : {}),
      },
    });

    if (!lead) {
      throw new NotFoundError('Lead', leadId ?? contactId ?? '');
    }

    const from = lead.stage as LeadStage;
    if (!canTransitionLeadStage(from, to)) {
      throw new InvalidLeadStageTransitionError(from, to);
    }

    let updatedLead: PrismaLead = lead;
    let activity: PrismaLeadActivity | null = null;

    if (from !== to) {
      const now = new Date();
      const data = buildLeadUpdate(from, to, lossReason, now);
      const updated = await tx.lead.updateMany({
        where: { id: lead.id, tenantId, stage: lead.stage },
        data,
      });

      if (updated.count === 0) {
        throw new LeadStageConflictError();
      }

      updatedLead = await tx.lead.findUniqueOrThrow({ where: { id: lead.id } });

      activity = await tx.leadActivity.create({
        data: {
          tenantId,
          leadId: lead.id,
          userId: actorId,
          type: 'STATUS_CHANGED',
          title: `Etapa alterada: ${getLeadStageLabel(from)} → ${getLeadStageLabel(to)}`,
          description: reason,
          metadata: {
            from,
            to,
            reason,
            lossReason,
            source,
            previousStatus: lead.status,
            status: updatedLead.status,
            actorId,
          },
          occurredAt: now,
        },
      });
    }

    const ticketsToSync = await tx.ticket.findMany({
      where: {
        tenantId,
        contactId: lead.contactId,
        status: { in: [...OPEN_TICKET_STATUSES] },
        stage: { not: to },
      },
      select: { id: true },
    });
    const syncedTicketIds = ticketsToSync.map((ticket) => ticket.id);

    if (syncedTicketIds.length > 0) {
      await tx.ticket.updateMany({
        where: { tenantId, id: { in: syncedTicketIds } },
        data: { stage: to },
      });
    }

    // Por último na transação: retorno para o Margens (só contato com vínculo de lá; falha não desfaz a mudança).
    if (activity) {
      await emitLeadStageChanged(tx, {
        tenantId,
        lead: updatedLead,
        from,
        to,
        lossReason,
        activityId: activity.id,
        occurredAt: activity.occurredAt,
      });
    }

    return {
      lead: updatedLead,
      previousStage: from,
      stage: to,
      changed: from !== to,
      activity,
      syncedTicketIds,
    } satisfies SetLeadStageResult;
  });

  await broadcastLeadStageChange(tenantId, result, source, actorId);

  return result;
};

/**
 * O motivo de perda chegou depois da mudança de etapa: o Inbox move o lead para `perdido` e só então fecha a conversa
 * com o motivo (que antes ficava só como texto no ticket). Grava o código em `Lead.lostReason` quando o lead do
 * contato está em `perdido` sem código de motivo, e completa o retorno para o Margens. Nunca lança: o fechamento da
 * conversa já aconteceu.
 */
export const recordLossReasonForContact = async ({
  tenantId,
  contactId,
  lossReason: rawLossReason,
  reason,
}: {
  tenantId: string;
  contactId: string;
  lossReason?: string | null;
  reason?: string | null;
}): Promise<LossReasonCode | null> => {
  // Aqui o texto livre NÃO vira `outro`: o motivo de fechamento de uma conversa nem sempre fala da perda do lead.
  const lossReason = parseLossReason(rawLossReason) ?? parseLossReason(reason);
  if (!lossReason) {
    return null;
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const lead = await tx.lead.findFirst({
        where: { tenantId, contactId, contact: { tenantId } },
        select: { id: true, stage: true, lostReason: true },
      });
      // Só completa o que falta: lead em `perdido` sem código (nulo ou texto livre antigo). Código já gravado fica.
      const alreadyCoded = lead?.lostReason ? parseLossReason(lead.lostReason) === lead.lostReason : false;
      if (!lead || lead.stage !== 'perdido' || alreadyCoded) {
        return null;
      }
      const updated = await tx.lead.updateMany({
        where: { id: lead.id, tenantId, stage: 'perdido', lostReason: lead.lostReason },
        data: { lostReason: lossReason },
      });
      if (updated.count === 0) {
        return null;
      }
      const activity = await tx.leadActivity.findFirst({
        where: { tenantId, leadId: lead.id, type: 'STATUS_CHANGED' },
        orderBy: { occurredAt: 'desc' },
        select: { id: true, metadata: true },
      });
      const metadata = activity?.metadata as { from?: unknown; to?: unknown } | null | undefined;
      const from = metadata?.to === 'perdido' ? (parseLeadStage(metadata.from, { legacy: false }) as LeadStage | null) : null;
      await emitLossReasonRecorded(tx, {
        tenantId,
        contactId,
        from,
        lossReason,
        activityId: activity && metadata?.to === 'perdido' ? activity.id : `lead:${lead.id}`,
        now: new Date(),
      });
      return lossReason;
    });
  } catch (error) {
    logger.error('leadStage.lossReason.recordFailed', {
      tenantId,
      contactId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
};

const broadcastLeadStageChange = async (
  tenantId: string,
  result: SetLeadStageResult,
  source: LeadStageChangeSource,
  actorId: string | null
): Promise<void> => {
  for (const ticketId of result.syncedTicketIds) {
    try {
      const ticket = await findTicketById(tenantId, ticketId);
      if (!ticket) continue;
      const envelope = buildTicketRealtimeEnvelope({
        tenantId,
        ticket,
        instanceId: resolveWhatsAppInstanceId(ticket),
      });
      emitTicketRealtimeEnvelope(tenantId, ticket, envelope, actorId);
    } catch (error) {
      logger.warn('leadStage.realtime.ticketFailed', { tenantId, ticketId, error });
    }
  }

  if (!result.changed) {
    return;
  }

  try {
    emitToTenant(tenantId, 'leads.updated', {
      tenantId,
      leadId: result.lead.id,
      contactId: result.lead.contactId,
      stage: result.stage,
      previousStage: result.previousStage,
      source,
      ticketIds: result.syncedTicketIds,
      lead: result.lead,
      leadActivity: result.activity,
    });
  } catch (error) {
    logger.warn('leadStage.realtime.leadFailed', { tenantId, leadId: result.lead.id, error });
  }
};

type LeadStageErrorBody = {
  success: false;
  error: { code: string; message: string; details?: Record<string, unknown> };
};

/**
 * Responde erros de mudança de etapa no formato `{ success: false, error: { code, message } }`.
 * Devolve `false` quando o erro não é de etapa (o chamador deve relançar).
 */
export const sendLeadStageError = (res: Response, error: unknown): boolean => {
  const send = (status: number, body: LeadStageErrorBody) => {
    res.locals.errorCode = body.error.code;
    res.status(status).json(body);
    return true;
  };

  if (error instanceof InvalidLeadStageTransitionError) {
    return send(409, {
      success: false,
      error: {
        code: 'INVALID_STAGE_TRANSITION',
        message: describeInvalidTransition(error.from, error.to),
        details: { from: error.from, to: error.to },
      },
    });
  }

  if (error instanceof LeadStageConflictError) {
    return send(409, { success: false, error: { code: 'STAGE_CONFLICT', message: STAGE_CONFLICT_MESSAGE } });
  }

  if (error instanceof NotFoundError) {
    return send(404, { success: false, error: { code: 'NOT_FOUND', message: 'Lead não encontrado.' } });
  }

  return false;
};

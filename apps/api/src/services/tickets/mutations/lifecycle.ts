import { emitToUser } from '../../../lib/socket-registry';
import { ConflictError, NotFoundError } from '@ticketz/core';
import {
  assignTicket as storageAssignTicket,
  closeTicket as storageCloseTicket,
  createTicket as storageCreateTicket,
  findTicketById as storageFindTicketById,
  findTicketsByContact,
  updateTicket as storageUpdateTicket,
} from '@ticketz/storage';
import type { CreateTicketDTO, Ticket, UpdateTicketDTO } from '../../../types/tickets';
import { createTicketNote, type TicketNote } from '../../../data/ticket-note-store';
import type { CreateTicketNoteInput, TicketNoteAuthor } from '../types';
import { emitTicketEvent, buildTicketRealtimeEnvelope, emitTicketRealtimeEnvelope } from '../shared/realtime';
import { resolveWhatsAppInstanceId } from '../shared/whatsapp';
import { handleDatabaseError, isForeignKeyViolation } from '../shared/prisma-helpers';
import { OPEN_STATUSES } from '../constants';
import { prisma } from '../../../lib/prisma';
import { recordLossReasonForContact, setLeadStage } from '../../leads/lead-stage-service';

export type UpdateTicketOptions = {
  /** Usuário que fez a alteração (registrado na atividade do lead quando a etapa muda). */
  actorId?: string | null;
  /** Código do motivo de perda (LossReasonCode), quando a etapa vai para `perdido` ou a conversa fecha como perda. */
  lossReason?: string | null;
};

/**
 * Funil único: a etapa pertence ao lead. Se o contato do ticket tem lead, a mudança de etapa passa
 * por `setLeadStage` (valida a transição, atualiza o lead e todas as conversas abertas do contato).
 * Sem lead, apenas o ticket é atualizado.
 */
const syncLeadStageFromTicket = async (
  tenantId: string,
  ticketId: string,
  stage: NonNullable<UpdateTicketDTO['stage']>,
  actorId: string | null,
  loss: { lossReason?: string | null; reason?: string | null } = {}
): Promise<void> => {
  const current = await storageFindTicketById(tenantId, ticketId);
  if (!current) {
    throw new NotFoundError('Ticket', ticketId);
  }

  const lead = await prisma.lead.findFirst({
    where: { tenantId, contactId: current.contactId, contact: { tenantId } },
    select: { id: true },
  });
  if (!lead) {
    return;
  }

  await setLeadStage({
    tenantId,
    leadId: lead.id,
    stage,
    actorId,
    source: 'inbox',
    ...(stage === 'perdido' ? { lossReason: loss.lossReason ?? null, reason: loss.reason ?? null } : {}),
  });
};

export const createTicket = async (input: CreateTicketDTO): Promise<Ticket> => {
  const existingTickets = await findTicketsByContact(input.tenantId, input.contactId);
  const openTicket = existingTickets.find((ticket) => OPEN_STATUSES.has(ticket.status));

  if (openTicket) {
    throw new ConflictError('Contact already has an open ticket', {
      existingTicketId: openTicket.id,
    });
  }

  try {
    const ticket = await storageCreateTicket(input);
    emitTicketEvent(input.tenantId, ticket.id, 'ticket.created', ticket, ticket.userId ?? null);

    const ticketEnvelope = buildTicketRealtimeEnvelope({
      tenantId: input.tenantId,
      ticket,
      instanceId: resolveWhatsAppInstanceId(ticket),
    });

    emitTicketRealtimeEnvelope(input.tenantId, ticket, ticketEnvelope, ticket.userId ?? null);
    return ticket;
  } catch (error) {
    if (isForeignKeyViolation(error, 'contactId')) {
      throw new NotFoundError('Contact', input.contactId);
    }

    if (isForeignKeyViolation(error, 'queueId')) {
      throw new NotFoundError('Queue', input.queueId);
    }

    handleDatabaseError(error, {
      action: 'createTicket',
      tenantId: input.tenantId,
      contactId: input.contactId,
      queueId: input.queueId,
    });
    throw error;
  }
};

export const updateTicket = async (
  tenantId: string,
  ticketId: string,
  input: UpdateTicketDTO,
  options: UpdateTicketOptions = {}
): Promise<Ticket> => {
  let updated: Ticket | null = null;

  if (input.stage) {
    await syncLeadStageFromTicket(tenantId, ticketId, input.stage, options.actorId ?? null, {
      lossReason: options.lossReason ?? null,
      reason: input.closeReason ?? null,
    });
  }

  try {
    updated = await storageUpdateTicket(tenantId, ticketId, input);
  } catch (error) {
    if (input.queueId && isForeignKeyViolation(error, 'queueId')) {
      throw new NotFoundError('Queue', input.queueId);
    }

    handleDatabaseError(error, {
      action: 'updateTicket',
      tenantId,
      ticketId,
    });
    throw error;
  }
  if (!updated) {
    throw new NotFoundError('Ticket', ticketId);
  }

  // Fechamento pelo Inbox: o motivo de perda vem junto com o status (depois de a etapa já ter ido para `perdido`).
  if (input.status === 'CLOSED' && (options.lossReason || input.closeReason)) {
    await recordLossReasonForContact({
      tenantId,
      contactId: updated.contactId,
      lossReason: options.lossReason ?? null,
      reason: input.closeReason ?? null,
    });
  }

  const ticketEnvelope = buildTicketRealtimeEnvelope({
    tenantId,
    ticket: updated,
    instanceId: resolveWhatsAppInstanceId(updated),
  });

  emitTicketRealtimeEnvelope(tenantId, updated, ticketEnvelope, updated.userId ?? null);
  return updated;
};

export const assignTicket = async (
  tenantId: string,
  ticketId: string,
  userId: string
): Promise<Ticket> => {
  let updated: Ticket | null = null;

  try {
    updated = await storageAssignTicket(tenantId, ticketId, userId);
  } catch (error) {
    handleDatabaseError(error, {
      action: 'assignTicket',
      tenantId,
      ticketId,
      userId,
    });
    throw error;
  }
  if (!updated) {
    throw new NotFoundError('Ticket', ticketId);
  }

  const ticketEnvelope = buildTicketRealtimeEnvelope({
    tenantId,
    ticket: updated,
    instanceId: resolveWhatsAppInstanceId(updated),
  });

  emitTicketRealtimeEnvelope(tenantId, updated, ticketEnvelope, userId ?? null);
  return updated;
};

export const closeTicket = async (
  tenantId: string,
  ticketId: string,
  reason: string | undefined,
  userId: string | undefined,
  options: Pick<UpdateTicketOptions, 'lossReason'> = {}
): Promise<Ticket> => {
  let updated: Ticket | null = null;

  try {
    updated = await storageCloseTicket(tenantId, ticketId, reason, userId);
  } catch (error) {
    handleDatabaseError(error, {
      action: 'closeTicket',
      tenantId,
      ticketId,
    });
    throw error;
  }
  if (!updated) {
    throw new NotFoundError('Ticket', ticketId);
  }

  if (options.lossReason || reason) {
    await recordLossReasonForContact({
      tenantId,
      contactId: updated.contactId,
      lossReason: options.lossReason ?? null,
      reason: reason ?? null,
    });
  }

  const actorId = userId ?? updated.userId ?? null;
  const ticketEnvelope = buildTicketRealtimeEnvelope({
    tenantId,
    ticket: updated,
    instanceId: resolveWhatsAppInstanceId(updated),
  });

  emitTicketRealtimeEnvelope(tenantId, updated, ticketEnvelope, actorId);
  return updated;
};

export const addTicketNote = async (
  tenantId: string,
  ticketId: string,
  author: TicketNoteAuthor,
  input: CreateTicketNoteInput
): Promise<TicketNote> => {
  const ticket = await storageFindTicketById(tenantId, ticketId);
  if (!ticket) {
    throw new NotFoundError('Ticket', ticketId);
  }

  const notePayload: Parameters<typeof createTicketNote>[0] = {
    tenantId,
    ticketId,
    authorId: author.id,
    authorName: author.name ?? null,
    authorAvatar: author.avatar ?? null,
    body: input.body,
  };

  if (input.visibility) {
    notePayload.visibility = input.visibility;
  }

  if (Array.isArray(input.tags)) {
    notePayload.tags = input.tags;
  }

  if (input.metadata) {
    notePayload.metadata = input.metadata;
  }

  const note = await createTicketNote(notePayload);

  if (note.visibility === 'private') {
    emitToUser(author.id, 'ticket.note.created', note);
  } else {
    emitTicketEvent(tenantId, ticketId, 'ticket.note.created', note, author.id);
  }

  const ticketEnvelope = buildTicketRealtimeEnvelope({
    tenantId,
    ticket,
    instanceId: resolveWhatsAppInstanceId(ticket),
  });

  emitTicketRealtimeEnvelope(tenantId, ticket, ticketEnvelope, author.id);

  return note;
};

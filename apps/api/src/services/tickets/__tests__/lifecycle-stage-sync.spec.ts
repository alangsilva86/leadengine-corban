import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findTicketById: vi.fn(),
  updateTicket: vi.fn(),
  leadFindFirst: vi.fn(),
  setLeadStage: vi.fn(),
  recordLossReasonForContact: vi.fn(),
  closeTicket: vi.fn(),
  emitTicketRealtimeEnvelope: vi.fn(),
}));

vi.mock('@ticketz/storage', () => ({
  assignTicket: vi.fn(),
  closeTicket: mocks.closeTicket,
  createTicket: vi.fn(),
  findTicketById: mocks.findTicketById,
  findTicketsByContact: vi.fn(),
  updateTicket: mocks.updateTicket,
}));
vi.mock('../../../lib/prisma', () => ({ prisma: { lead: { findFirst: mocks.leadFindFirst } } }));
vi.mock('../../leads/lead-stage-service', () => ({
  setLeadStage: mocks.setLeadStage,
  recordLossReasonForContact: mocks.recordLossReasonForContact,
}));
vi.mock('../shared/realtime', () => ({
  buildTicketRealtimeEnvelope: vi.fn(() => ({})),
  emitTicketEvent: vi.fn(),
  emitTicketRealtimeEnvelope: mocks.emitTicketRealtimeEnvelope,
}));

import { closeTicket, updateTicket } from '../mutations/lifecycle';

const ticket = { id: 'ticket-1', tenantId: 'tenant-1', contactId: 'contact-1', status: 'OPEN', stage: 'novo', metadata: {} };

describe('lifecycle.updateTicket — etapa do lead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findTicketById.mockResolvedValue(ticket);
    mocks.updateTicket.mockImplementation(async (_tenantId, _id, input) => ({ ...ticket, ...input }));
    mocks.setLeadStage.mockResolvedValue({ changed: true, syncedTicketIds: ['ticket-1'] });
  });

  it('routes the stage change through setLeadStage when the contact has a lead', async () => {
    mocks.leadFindFirst.mockResolvedValue({ id: 'lead-1' });

    const updated = await updateTicket('tenant-1', 'ticket-1', { stage: 'proposta', priority: 'HIGH' }, { actorId: 'user-1' });

    expect(mocks.leadFindFirst).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-1', contactId: 'contact-1', contact: { tenantId: 'tenant-1' } },
      select: { id: true },
    });
    expect(mocks.setLeadStage).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      leadId: 'lead-1',
      stage: 'proposta',
      actorId: 'user-1',
      source: 'inbox',
    });
    expect(mocks.setLeadStage.mock.invocationCallOrder[0]).toBeLessThan(mocks.updateTicket.mock.invocationCallOrder[0]);
    expect(mocks.updateTicket).toHaveBeenCalledWith('tenant-1', 'ticket-1', { stage: 'proposta', priority: 'HIGH' });
    expect(updated.stage).toBe('proposta');
  });

  it('only updates the ticket when the contact has no lead', async () => {
    mocks.leadFindFirst.mockResolvedValue(null);

    await updateTicket('tenant-1', 'ticket-1', { stage: 'qualificacao' });

    expect(mocks.setLeadStage).not.toHaveBeenCalled();
    expect(mocks.updateTicket).toHaveBeenCalledWith('tenant-1', 'ticket-1', { stage: 'qualificacao' });
  });

  it('does not touch the ticket when the lead transition is rejected', async () => {
    mocks.leadFindFirst.mockResolvedValue({ id: 'lead-1' });
    mocks.setLeadStage.mockRejectedValue(new Error('INVALID_STAGE_TRANSITION'));

    await expect(updateTicket('tenant-1', 'ticket-1', { stage: 'proposta' })).rejects.toThrow('INVALID_STAGE_TRANSITION');
    expect(mocks.updateTicket).not.toHaveBeenCalled();
  });

  it('perdido: o código do motivo de perda (e o texto) seguem para o lead na mesma chamada', async () => {
    mocks.leadFindFirst.mockResolvedValue({ id: 'lead-1' });

    await updateTicket('tenant-1', 'ticket-1', { stage: 'perdido', closeReason: 'atendeu outra pessoa' }, { actorId: 'user-1', lossReason: 'numero_errado' });

    expect(mocks.setLeadStage).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      leadId: 'lead-1',
      stage: 'perdido',
      actorId: 'user-1',
      source: 'inbox',
      lossReason: 'numero_errado',
      reason: 'atendeu outra pessoa',
    });
    // Sem mudança de status para CLOSED não há "motivo que chegou depois" a completar.
    expect(mocks.recordLossReasonForContact).not.toHaveBeenCalled();
  });

  it('fechamento pelo Inbox (status CLOSED com motivo): grava o motivo de perda no lead do contato, não só no ticket', async () => {
    // É o que o web faz hoje: a etapa já foi para perdido; o motivo vem como texto junto com o status.
    await updateTicket('tenant-1', 'ticket-1', { status: 'CLOSED', closeReason: 'Sem interesse — já contratou' });
    expect(mocks.recordLossReasonForContact).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      contactId: 'contact-1',
      lossReason: null,
      reason: 'Sem interesse — já contratou',
    });
    expect(mocks.updateTicket.mock.invocationCallOrder[0]).toBeLessThan(mocks.recordLossReasonForContact.mock.invocationCallOrder[0]!);

    mocks.recordLossReasonForContact.mockClear();
    await updateTicket('tenant-1', 'ticket-1', { status: 'CLOSED' }, { lossReason: 'sem_margem' });
    expect(mocks.recordLossReasonForContact).toHaveBeenCalledWith({ tenantId: 'tenant-1', contactId: 'contact-1', lossReason: 'sem_margem', reason: null });

    // Ganho (RESOLVED), reabertura ou fechamento sem motivo não tocam no motivo de perda.
    mocks.recordLossReasonForContact.mockClear();
    await updateTicket('tenant-1', 'ticket-1', { status: 'RESOLVED', closeReason: 'Contrato assinado' });
    await updateTicket('tenant-1', 'ticket-1', { status: 'CLOSED' });
    expect(mocks.recordLossReasonForContact).not.toHaveBeenCalled();
  });

  it('closeTicket também leva o motivo de perda para o lead', async () => {
    mocks.closeTicket.mockResolvedValue({ ...ticket, status: 'CLOSED' });
    await closeTicket('tenant-1', 'ticket-1', 'Número errado', 'user-1');
    expect(mocks.recordLossReasonForContact).toHaveBeenCalledWith({ tenantId: 'tenant-1', contactId: 'contact-1', lossReason: null, reason: 'Número errado' });

    mocks.recordLossReasonForContact.mockClear();
    await closeTicket('tenant-1', 'ticket-1', undefined, 'user-1', { lossReason: 'falecido' });
    expect(mocks.recordLossReasonForContact).toHaveBeenCalledWith({ tenantId: 'tenant-1', contactId: 'contact-1', lossReason: 'falecido', reason: null });

    mocks.recordLossReasonForContact.mockClear();
    await closeTicket('tenant-1', 'ticket-1', undefined, 'user-1');
    expect(mocks.recordLossReasonForContact).not.toHaveBeenCalled();
  });

  it('skips the lead lookup when the stage is not being changed', async () => {
    await updateTicket('tenant-1', 'ticket-1', { priority: 'LOW' });

    expect(mocks.findTicketById).not.toHaveBeenCalled();
    expect(mocks.leadFindFirst).not.toHaveBeenCalled();
    expect(mocks.setLeadStage).not.toHaveBeenCalled();
  });
});

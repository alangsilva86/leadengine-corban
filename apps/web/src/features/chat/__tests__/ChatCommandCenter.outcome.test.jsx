/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render as rtlRender } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import ChatCommandCenter from '../containers/ChatCommandCenterContainer.tsx';

// O Inbox lê parâmetros de URL (deep link ?contactId=) pelo roteador, como no app.
const render = (ui, options) => rtlRender(ui, { wrapper: MemoryRouter, ...options });

const apiMock = vi.hoisted(() => ({
  apiGet: vi.fn(async () => ({ mode: 'assist' })),
  apiPost: vi.fn(async () => ({})),
}));

vi.mock('@/lib/api.js', () => ({ __esModule: true, apiGet: apiMock.apiGet, apiPost: apiMock.apiPost }));

vi.mock('@/lib/auth.js', () => {
  const mock = {
    getAuthToken: vi.fn(() => null),
    setAuthToken: vi.fn(),
    clearAuthToken: vi.fn(),
    onAuthTokenChange: vi.fn(() => () => {}),
    getTenantId: vi.fn(() => 'test-tenant'),
    setTenantId: vi.fn(),
    clearTenantId: vi.fn(),
    onTenantIdChange: vi.fn(() => () => {}),
    loginWithCredentials: vi.fn(async () => ({ token: null, tenantId: 'test-tenant', payload: { mode: 'demo' } })),
    logout: vi.fn(),
  };
  return { ...mock, default: mock };
});

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn() },
}));

const ConversationAreaMock = vi.hoisted(() => {
  const mock = vi.fn((props) => {
    mock.props = props;
    return <div data-testid="conversation-area" />;
  });
  return mock;
});

vi.mock('../components/ConversationArea/ConversationArea.jsx', () => ({ __esModule: true, default: ConversationAreaMock }));

vi.mock('../components/layout/InboxAppShell.jsx', () => ({
  __esModule: true,
  default: ({ sidebar, toolbar, children }) => (
    <div>
      <div>{sidebar}</div>
      <div>{toolbar}</div>
      <div>{children}</div>
    </div>
  ),
}));

vi.mock('../components/QueueList/QueueList.jsx', () => ({ __esModule: true, default: () => <div data-testid="queue-list" /> }));
vi.mock('../components/FilterToolbar/FilterToolbar.jsx', () => ({ __esModule: true, default: () => <div data-testid="filter-toolbar" /> }));
vi.mock('../components/ManualConversationDialog.jsx', () => ({ __esModule: true, default: () => <div data-testid="manual-conversation-dialog" /> }));
vi.mock('../components/ConversationArea/LossReasonDialog.jsx', () => ({ __esModule: true, default: () => null }));

vi.mock('../hooks/useManualConversationLauncher.js', () => ({
  __esModule: true,
  useManualConversationLauncher: () => ({ launch: vi.fn(), isPending: false }),
}));

vi.mock('../api/useUpdateContactField', () => ({ __esModule: true, default: () => ({ mutateAsync: vi.fn(async () => ({})) }) }));
vi.mock('../api/useUpdateNextStep.js', () => ({ __esModule: true, default: () => ({ mutateAsync: vi.fn(), isPending: false }) }));

/** Ordem em que as chamadas saem: os dados do negócio precisam chegar antes da etapa "Ganho". */
const { calls, stageMutation, dealMutation, useUpdateDealFieldsMock } = vi.hoisted(() => {
  const calls = [];
  const stageMutation = { mutateAsync: vi.fn(), isPending: false, variables: undefined };
  const dealMutation = { mutateAsync: vi.fn() };
  return { calls, stageMutation, dealMutation, useUpdateDealFieldsMock: vi.fn(() => dealMutation) };
});

vi.mock('../api/useTicketStageMutation.js', () => ({ __esModule: true, default: () => stageMutation }));
vi.mock('../api/useUpdateDealFields.js', () => ({ __esModule: true, default: useUpdateDealFieldsMock }));

let mockController;

vi.mock('../hooks/useChatController.js', () => ({ __esModule: true, default: vi.fn(() => mockController) }));

const buildController = ({ lead = { id: 'lead-7', stage: 'proposta' }, stage = 'proposta' } = {}) => ({
  tickets: [],
  selectedTicketId: 'ticket-1',
  selectedTicket: {
    id: 'ticket-1',
    stage,
    lead,
    contact: { id: 'contact-1', name: 'Cliente Teste', phone: '+5562999990000' },
    metadata: {},
  },
  conversation: { timeline: [] },
  messagesQuery: { data: { pages: [] }, hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn() },
  sendMessageMutation: { mutate: vi.fn(), isPending: false, error: null },
  notesMutation: { mutate: vi.fn(), isPending: false },
  statusMutation: {
    mutateAsync: vi.fn(async (payload) => {
      calls.push(['status', payload]);
      return {};
    }),
    isPending: false,
  },
  assignMutation: { mutate: vi.fn() },
  ticketsQuery: { isFetching: false, refetch: vi.fn() },
  queueAlerts: [],
  typingIndicator: { agentsTyping: [], broadcastTyping: vi.fn() },
  metrics: {},
  filters: { search: '' },
  setFilters: vi.fn(),
  setSearch: vi.fn(),
  selectTicket: vi.fn(),
});

const DEAL = { installmentCents: 43510, releasedCents: 1825007, termMonths: 84, product: 'PAYROLL_LOAN', bank: 'Banco Exemplo' };

const registerResult = (payload) => ConversationAreaMock.props.onRegisterResult(payload);

describe('ChatCommandCenter: resultado da conversa', () => {
  beforeEach(() => {
    calls.length = 0;
    stageMutation.mutateAsync.mockImplementation(async (variables) => {
      calls.push(['stage', variables]);
      return {};
    });
    dealMutation.mutateAsync.mockImplementation(async (variables) => {
      calls.push(['deal', variables]);
      return { id: 'lead-7' };
    });
    mockController = buildController();
    ConversationAreaMock.mockClear();
    ConversationAreaMock.props = undefined;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('Ganho: grava os dados do negócio no lead, muda a etapa e fecha a conversa, nesta ordem', async () => {
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);
    expect(useUpdateDealFieldsMock).toHaveBeenCalledWith({ leadId: 'lead-7' });

    await registerResult({ outcome: 'won', deal: DEAL, reason: 'Fechado por telefone' });

    expect(calls.map(([kind]) => kind)).toEqual(['deal', 'stage', 'status']);
    // Formato da rota: reais (número) em installmentValue/netValue; o servidor grava de volta em centavos.
    expect(calls[0][1]).toEqual({
      targetLeadId: 'lead-7',
      data: { installmentValue: 435.1, netValue: 18250.07, term: 84, product: 'PAYROLL_LOAN', bank: 'Banco Exemplo' },
    });
    expect(Math.round(calls[0][1].data.installmentValue * 100)).toBe(DEAL.installmentCents);
    expect(Math.round(calls[0][1].data.netValue * 100)).toBe(DEAL.releasedCents);
    expect(calls[1][1]).toEqual({ ticketId: 'ticket-1', stage: 'ganho' });
    expect(calls[2][1]).toEqual({ ticketId: 'ticket-1', status: 'RESOLVED', reason: 'Fechado por telefone' });
    expect(toast.success).toHaveBeenCalledWith('Resultado registrado.');
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('Ganho sem dados preenchidos não chama a rota do negócio', async () => {
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await registerResult({ outcome: 'won', deal: {} });

    expect(dealMutation.mutateAsync).not.toHaveBeenCalled();
    expect(calls.map(([kind]) => kind)).toEqual(['stage', 'status']);
  });

  it('servidor sem a rota do negócio (404): registra o resultado e avisa que os dados não foram gravados', async () => {
    dealMutation.mutateAsync.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await registerResult({ outcome: 'won', deal: DEAL });

    expect(calls.map(([kind]) => kind)).toEqual(['stage', 'status']);
    expect(toast.warning).toHaveBeenCalledWith('Resultado registrado sem os dados do negócio', expect.objectContaining({ description: expect.any(String) }));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a API recusa os dados do negócio: nada muda e o erro volta para o diálogo', async () => {
    dealMutation.mutateAsync.mockRejectedValue(
      Object.assign(new Error('Prazo inválido.'), { status: 400, payload: { error: { code: 'VALIDATION_ERROR', message: 'Prazo inválido.' } } }),
    );
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await expect(registerResult({ outcome: 'won', deal: DEAL })).rejects.toThrow('Prazo inválido.');

    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith('Não foi possível concluir. Tente novamente.', { description: 'Prazo inválido.' });
  });

  it('conversa sem lead: fecha a conversa e avisa que os dados do negócio ficaram de fora', async () => {
    mockController = buildController({ lead: null });
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await registerResult({ outcome: 'won', deal: DEAL });

    expect(dealMutation.mutateAsync).not.toHaveBeenCalled();
    expect(calls.at(-1)[0]).toBe('status');
    expect(toast.warning).toHaveBeenCalled();
  });

  it('Perda: o código do motivo acompanha a etapa "Perdido" e o texto fecha a conversa', async () => {
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await registerResult({ outcome: 'lost', reason: 'Sem margem disponível — margem zerada no portal', lossReason: 'sem_margem' });

    expect(dealMutation.mutateAsync).not.toHaveBeenCalled();
    expect(calls).toEqual([
      ['stage', { ticketId: 'ticket-1', stage: 'perdido', lossReason: 'sem_margem' }],
      ['status', { ticketId: 'ticket-1', status: 'CLOSED', reason: 'Sem margem disponível — margem zerada no portal', lossReason: 'sem_margem' }],
    ]);
  });

  it('lead já em "Perdido": a etapa não muda, mas o código vai com o fechamento', async () => {
    mockController = buildController({ stage: 'perdido', lead: { id: 'lead-7', stage: 'perdido' } });
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await registerResult({ outcome: 'lost', reason: 'Falecido', lossReason: 'falecido' });

    expect(calls).toEqual([['status', { ticketId: 'ticket-1', status: 'CLOSED', reason: 'Falecido', lossReason: 'falecido' }]]);
  });

  it('Perda com código desconhecido não manda o campo', async () => {
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-42' }} />);

    await registerResult({ outcome: 'lost', reason: 'Outro', lossReason: 'qualquer coisa' });

    expect(calls[0]).toEqual(['stage', { ticketId: 'ticket-1', stage: 'perdido' }]);
    expect(calls[1]).toEqual(['status', { ticketId: 'ticket-1', status: 'CLOSED', reason: 'Outro' }]);
  });
});

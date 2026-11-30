/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render as rtlRender, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatCommandCenter from '../containers/ChatCommandCenterContainer.tsx';

const render = (ui) => rtlRender(ui, { wrapper: MemoryRouter });

const apiMock = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(async () => ({})),
}));

vi.mock('@/lib/api.js', () => ({ __esModule: true, apiGet: apiMock.apiGet, apiPost: apiMock.apiPost }));

vi.mock('@/lib/auth.js', () => {
  const mock = {
    getAuthToken: vi.fn(() => null),
    getTenantId: vi.fn(() => 'test-tenant'),
    onTenantIdChange: vi.fn(() => () => {}),
    onAuthTokenChange: vi.fn(() => () => {}),
    getAuthPayload: vi.fn(() => null),
  };
  return { ...mock, default: mock };
});

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn() },
}));

const captured = vi.hoisted(() => ({ conversation: null, toolbar: null }));

vi.mock('../components/ConversationArea/ConversationArea.jsx', () => ({
  __esModule: true,
  default: (props) => {
    captured.conversation = props;
    return <div data-testid="conversation-area" />;
  },
}));
vi.mock('../components/FilterToolbar/FilterToolbar.jsx', () => ({
  __esModule: true,
  default: (props) => {
    captured.toolbar = props;
    return <div data-testid="filter-toolbar" />;
  },
}));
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
vi.mock('../components/QueueList/QueueList.jsx', () => ({ __esModule: true, default: () => <div /> }));
vi.mock('../components/ManualConversationDialog.jsx', () => ({ __esModule: true, default: () => <div /> }));
vi.mock('../hooks/useManualConversationLauncher.js', () => ({
  __esModule: true,
  useManualConversationLauncher: () => ({ launch: vi.fn(), isPending: false, isAvailable: true, reset: vi.fn() }),
}));
vi.mock('../api/useUpdateNextStep.js', () => ({ __esModule: true, default: () => ({ mutateAsync: vi.fn(), isPending: false }) }));
vi.mock('../api/useUpdateContactField', () => ({ __esModule: true, default: () => ({ mutateAsync: vi.fn() }) }));
vi.mock('../api/useTicketStageMutation.js', () => ({
  __esModule: true,
  default: () => ({ mutateAsync: vi.fn(), isPending: false, variables: undefined }),
}));
vi.mock('../api/useUpdateDealFields.js', () => ({ __esModule: true, default: () => ({ mutateAsync: vi.fn() }) }));

let mockController;
vi.mock('../hooks/useChatController.js', () => ({ __esModule: true, default: vi.fn(() => mockController) }));

const instagramTicket = {
  id: 'ticket-ig',
  channel: 'INSTAGRAM',
  status: 'OPEN',
  contact: { id: 'contact-1', name: 'Maria', phone: '+5511988887777' },
  metadata: { meta: { channel: 'INSTAGRAM', assetId: 'asset-ig' } },
};
const whatsappTicket = {
  id: 'ticket-wa',
  channel: 'WHATSAPP',
  status: 'OPEN',
  contact: { id: 'contact-1', name: 'Maria', phone: '+5511988887777' },
  metadata: { sourceInstance: 'inst-1' },
};

const buildController = (overrides = {}) => ({
  tickets: [instagramTicket, whatsappTicket],
  allTickets: [instagramTicket, whatsappTicket],
  selectedTicketId: 'ticket-ig',
  selectedTicket: instagramTicket,
  conversation: { timeline: [] },
  messagesQuery: { data: { pages: [] } },
  sendMessageMutation: { mutateAsync: vi.fn(), isPending: false, error: null },
  notesMutation: { mutate: vi.fn(), isPending: false },
  statusMutation: { mutateAsync: vi.fn(), isPending: false },
  assignMutation: { mutate: vi.fn() },
  ticketsQuery: { isFetching: false, refetch: vi.fn() },
  queueAlerts: [],
  typingIndicator: { agentsTyping: [], broadcastTyping: vi.fn() },
  metrics: {},
  filters: { search: '' },
  setFilters: vi.fn(),
  setSearch: vi.fn(),
  selectTicket: vi.fn(),
  ...overrides,
});

describe('ChatCommandCenter — Messenger/Instagram', () => {
  beforeEach(() => {
    captured.conversation = null;
    captured.toolbar = null;
    apiMock.apiGet.mockImplementation(async (path) => {
      if (path === '/api/integrations/meta/status') {
        return {
          success: true,
          data: { assets: [{ id: 'asset-ig', kind: 'INSTAGRAM_ACCOUNT', status: 'ACTIVE', messagingEnabled: true, username: 'corban' }] },
        };
      }
      return { mode: 'assist' };
    });
    mockController = buildController();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('carrega os ativos da Meta e oferece o filtro por canal', async () => {
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-1' }} />);

    await waitFor(() => expect(captured.conversation?.metaAssets?.['asset-ig']).toMatchObject({ username: 'corban' }));
    expect(apiMock.apiGet).toHaveBeenCalledWith('/api/integrations/meta/status');
    expect(captured.toolbar.channelOptions.map((option) => option.value)).toEqual(['WHATSAPP', 'MESSENGER', 'INSTAGRAM']);
  });

  it('sem permissão para o status (403) segue sem ativos e sem quebrar', async () => {
    apiMock.apiGet.mockImplementation(async (path) => {
      if (path === '/api/integrations/meta/status') throw Object.assign(new Error('Sem permissão'), { status: 403 });
      return { mode: 'assist' };
    });
    mockController = buildController({ tickets: [whatsappTicket], allTickets: [whatsappTicket], selectedTicket: whatsappTicket, selectedTicketId: 'ticket-wa' });

    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-1' }} />);

    await waitFor(() => expect(apiMock.apiGet).toHaveBeenCalledWith('/api/integrations/meta/status'));
    expect(captured.conversation.metaAssets).toEqual({});
    // Tenant sem Messenger/Instagram: sem filtro de canal.
    expect(captured.toolbar.channelOptions).toEqual([]);
  });

  it('"Chamar no WhatsApp" abre a conversa de WhatsApp já aberta do contato', async () => {
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-1' }} />);

    await act(async () => {
      captured.conversation.onStartWhatsAppConversation(instagramTicket);
    });
    expect(mockController.selectTicket).toHaveBeenCalledWith('ticket-wa');
  });

  it('erros "WhatsApp não configurado" não bloqueiam a conversa do Instagram', async () => {
    mockController.sendMessageMutation.mutateAsync.mockImplementation(async () => {
      throw { message: 'Broker indisponível', payload: { code: 'BROKER_NOT_CONFIGURED' } };
    });
    render(<ChatCommandCenter tenantId="tenant-x" currentUser={{ id: 'agent-1' }} />);

    await act(async () => {
      await captured.conversation.onSendMessage({ content: 'Oi' });
    });
    expect(captured.conversation.composerDisabled).toBe(false);
    expect(captured.conversation.composerDisabledReason).toBeNull();
  });
});

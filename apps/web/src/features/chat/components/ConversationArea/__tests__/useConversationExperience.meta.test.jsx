/* @vitest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConversationExperience } from '../hooks/useConversationExperience.js';

const apiGetMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api.js', () => ({ __esModule: true, apiGet: apiGetMock, apiPost: vi.fn(async () => ({})) }));

vi.mock('../../../hooks/useAiSuggestions.js', () => ({
  __esModule: true,
  default: vi.fn(() => ({ requestSuggestions: vi.fn(), isLoading: false, data: null, error: null, reset: vi.fn() })),
}));

vi.mock('../../../hooks/useAiReplyStream.js', () => ({
  __esModule: true,
  default: vi.fn(() => ({
    status: 'idle',
    message: '',
    toolCalls: [],
    error: null,
    start: vi.fn(),
    cancel: vi.fn(),
    reset: vi.fn(),
  })),
}));

vi.mock('../../../hooks/useChatAutoscroll.js', () => ({
  __esModule: true,
  default: vi.fn(() => ({ scrollRef: { current: null }, scrollToBottom: vi.fn(), isNearBottom: true })),
}));

const loadInstancesMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/features/whatsapp/hooks/useWhatsAppInstances.jsx', () => ({
  __esModule: true,
  default: () => ({
    instances: [{ id: 'inst-1', name: 'Corban SP', status: 'connected', connected: true }],
    loadingInstances: false,
    instancesReady: true,
    loadInstances: loadInstancesMock,
  }),
}));

vi.mock('../../../utils/telemetry.js', () => ({ __esModule: true, default: vi.fn() }));

const messagesQuery = { data: { pages: [] }, hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn() };
const typingIndicator = { agentsTyping: [], broadcastTyping: vi.fn() };

const renderExperience = (props) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const onSendMessage = vi.fn(async () => true);
  const utils = renderHook(
    () =>
      useConversationExperience({
        conversation: { timeline: [] },
        messagesQuery,
        typingIndicator,
        onSendMessage,
        onCreateNote: vi.fn(),
        ...props,
      }),
    { wrapper },
  );
  return { ...utils, onSendMessage, queryClient };
};

const instagramTicket = {
  id: 'ticket-ig',
  channel: 'INSTAGRAM',
  status: 'OPEN',
  contact: { id: 'contact-1', name: 'Maria', phone: '+5511988887777' },
  timeline: { lastInboundAt: '2026-11-30T12:00:00.000Z' },
  metadata: {
    meta: {
      channel: 'INSTAGRAM',
      assetId: 'asset-ig',
      username: 'maria',
      referral: { source: 'ADS', adId: '1', adTitle: 'Consignado' },
    },
  },
};

describe('useConversationExperience — Messenger/Instagram', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('não usa número de WhatsApp, consulta a janela e expõe ativo e anúncio', async () => {
    apiGetMock.mockResolvedValue({
      success: true,
      data: { channel: 'INSTAGRAM', state: 'CLOSED', canSend: false, closesAt: null, humanAgentUntil: null },
    });
    const onStartWhatsAppConversation = vi.fn();
    const metaAssets = { 'asset-ig': { id: 'asset-ig', status: 'DISCONNECTED', username: 'corban.sp' } };

    const { result, onSendMessage, queryClient } = renderExperience({
      ticket: instagramTicket,
      metaAssets,
      onStartWhatsAppConversation,
      composerDisabled: true,
      composerDisabledReason: { title: 'WhatsApp não configurado' },
    });

    expect(result.current.composer.instanceSelector).toBeNull();
    expect(result.current.composer.disabled).toBe(false);
    expect(loadInstancesMock).not.toHaveBeenCalled();
    expect(result.current.meta).toMatchObject({ channel: 'INSTAGRAM', asset: metaAssets['asset-ig'], referral: { adTitle: 'Consignado' } });
    expect(result.current.header.props.metaAsset).toBe(metaAssets['asset-ig']);

    await waitFor(() => expect(result.current.composer.metaChannel.window?.state).toBe('closed'));
    expect(apiGetMock).toHaveBeenCalledWith('/api/integrations/meta/tickets/ticket-ig/window');
    expect(result.current.timeline.windowState).toMatchObject({ state: 'closed' });

    act(() => {
      result.current.composer.metaChannel.onCallOnWhatsApp();
    });
    expect(onStartWhatsAppConversation).toHaveBeenCalledWith(instagramTicket);

    await act(async () => {
      await result.current.composer.onSend({ content: 'Oi' });
    });
    expect(onSendMessage).toHaveBeenCalledWith({ content: 'Oi' });

    queryClient.clear();
  });

  it('janela indisponível (403) não bloqueia o composer', async () => {
    apiGetMock.mockRejectedValue(Object.assign(new Error('Sem permissão'), { status: 403 }));
    const { result, queryClient } = renderExperience({ ticket: instagramTicket });

    await waitFor(() => expect(apiGetMock).toHaveBeenCalled());
    await waitFor(() => expect(result.current.composer.metaChannel.loading).toBe(false));
    expect(result.current.composer.metaChannel.window).toBeNull();
    expect(result.current.composer.disabled).toBe(false);

    queryClient.clear();
  });

  it('WhatsApp segue com o seletor de número e sem consulta à Meta', async () => {
    const { result, onSendMessage, queryClient } = renderExperience({
      ticket: { id: 'ticket-wa', channel: 'WHATSAPP', contact: { id: 'c2' }, metadata: { sourceInstance: 'inst-1' } },
    });

    expect(result.current.composer.metaChannel).toBeNull();
    expect(result.current.meta).toBeNull();
    expect(result.current.composer.instanceSelector).not.toBeNull();
    expect(apiGetMock).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.composer.onSend({ content: 'Oi' });
    });
    expect(onSendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Oi', instanceId: 'inst-1' }));

    queryClient.clear();
  });
});

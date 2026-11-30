/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toastMock = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: toastMock,
}));

import useWhatsAppAvailability from '../useWhatsAppAvailability';

// Erros de envio do Messenger/Instagram (docs/meta-channels.md §5.3), no formato que lib/api.js lança.
describe('useWhatsAppAvailability — erros da Meta', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('409 META_WINDOW_CLOSED: aviso (não erro) com a frase da API e sem bloquear o composer do WhatsApp', () => {
    const { result } = renderHook(() => useWhatsAppAvailability({ selectedTicketId: 'ticket-ig' }));

    act(() => {
      result.current.notifyOutboundError(
        {
          status: 409,
          message: 'A janela fechou.',
          payload: {
            success: false,
            error: { code: 'META_WINDOW_CLOSED', message: 'Você só pode responder quando o cliente escrever de novo.' },
          },
        } as any,
        'fallback',
      );
    });

    expect(toastMock.warning).toHaveBeenCalledWith('Janela de resposta fechada', {
      description: 'Você só pode responder quando o cliente escrever de novo.',
    });
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(result.current.notice).toMatchObject({ code: 'META_WINDOW_CLOSED', tone: 'policy', kind: 'window' });
    expect(result.current.composerDisabled).toBe(false);
  });

  it('502 META_SEND_FAILED: issue.title + issue.action no toast e no aviso', () => {
    const { result } = renderHook(() => useWhatsAppAvailability({ selectedTicketId: 'ticket-ig' }));

    act(() => {
      result.current.notifyOutboundError(
        {
          status: 502,
          message: 'Falha',
          payload: {
            success: false,
            error: {
              code: 'META_SEND_FAILED',
              message: 'Falha ao enviar pela Meta',
              details: {
                issue: {
                  code: 'IG_MESSAGES_ACCESS_OFF',
                  title: 'O Instagram não liberou o acesso às mensagens',
                  action: 'No app do Instagram, ative "Permitir acesso às mensagens".',
                  helpUrl: 'https://help.example.com/ig',
                },
              },
            },
          },
        } as any,
        'fallback',
      );
    });

    expect(toastMock.error).toHaveBeenCalledWith('O Instagram não liberou o acesso às mensagens', {
      description: 'No app do Instagram, ative "Permitir acesso às mensagens".',
    });
    expect(result.current.notice).toMatchObject({
      code: 'META_SEND_FAILED',
      tone: 'error',
      title: 'O Instagram não liberou o acesso às mensagens',
      actionLabel: 'Ver como resolver',
      actionHref: 'https://help.example.com/ig',
    });
    expect(result.current.composerDisabled).toBe(false);
  });

  it('META_SEND_FAILED sem issue usa a mensagem da API', () => {
    const { result } = renderHook(() => useWhatsAppAvailability({ selectedTicketId: 'ticket-ms' }));

    act(() => {
      result.current.notifyOutboundError(
        { code: 'META_SEND_FAILED', message: 'A Meta recusou a mensagem.', error: { message: 'A Meta recusou a mensagem.' } } as any,
        'fallback',
      );
    });

    expect(toastMock.error).toHaveBeenCalledWith('Mensagem não enviada', { description: 'A Meta recusou a mensagem.' });
  });
});

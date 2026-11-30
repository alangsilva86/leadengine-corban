/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiPostMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api.js', () => ({
  apiPost: (...args) => apiPostMock(...args),
}));

vi.mock('@/lib/rate-limit.js', () => ({
  computeBackoffDelay: () => 0,
}));

vi.mock('../../utils/telemetry.js', () => ({ default: vi.fn() }));

import { useSendMessage } from '../useSendMessage.js';

const wrapper = ({ children }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);

const apiError = (status, code, details = {}) =>
  Object.assign(new Error('mensagem do servidor'), {
    status,
    payload: { success: false, error: { code, message: 'mensagem do servidor', details } },
  });

describe('useSendMessage', () => {
  afterEach(() => {
    apiPostMock.mockReset();
  });

  it.each([
    [429, 'OUTREACH_PACING'],
    [409, 'OUTSIDE_CONTACT_HOURS'],
    [423, 'NUMBER_RESTRICTED'],
    [503, 'NUMBER_RESTRICTED'],
  ])('never retries outreach policy blocks (%s %s)', async (status, code) => {
    apiPostMock.mockRejectedValue(apiError(status, code, { retryAt: '2026-11-25T10:00:00Z' }));
    const { result } = renderHook(() => useSendMessage({ fallbackTicketId: 't-1' }), { wrapper });

    let caught = null;
    await act(async () => {
      caught = await result.current.mutateAsync({ content: 'Olá' }).catch((error) => error);
    });

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(caught.payload.error).toMatchObject({ code, details: { retryAt: '2026-11-25T10:00:00Z' } });
  });

  it.each([
    [400, 'MEDIA_URL_NOT_ALLOWED', { reason: 'HOST_NOT_ALLOWED' }],
    [413, 'MEDIA_TOO_LARGE', { source: 'broker' }],
    [424, 'MEDIA_FETCH_FAILED', { reason: 'TIMEOUT', source: 'broker' }],
    // Mesmo com status que normalmente seria repetido, o código vence.
    [503, 'MEDIA_FETCH_FAILED', { reason: 'NETWORK_ERROR', source: 'broker' }],
  ])('never retries media errors (%s %s)', async (status, code, details) => {
    apiPostMock.mockRejectedValue(apiError(status, code, details));
    const { result } = renderHook(() => useSendMessage({ fallbackTicketId: 't-1' }), { wrapper });

    let caught = null;
    await act(async () => {
      caught = await result.current
        .mutateAsync({ type: 'image', mediaUrl: 'https://example.com/foto.jpg', content: '' })
        .catch((error) => error);
    });

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(caught.payload.error).toMatchObject({ code, details });
  });

  it.each([
    [409, 'META_WINDOW_CLOSED', {}],
    [502, 'META_SEND_FAILED', { issue: { code: 'TOKEN_INVALID', title: 'Conexão expirada', action: 'Reconecte a Página.' } }],
  ])('never retries Messenger/Instagram send errors (%s %s)', async (status, code, details) => {
    apiPostMock.mockRejectedValue(apiError(status, code, details));
    const { result } = renderHook(() => useSendMessage({ fallbackTicketId: 't-ig' }), { wrapper });

    let caught = null;
    await act(async () => {
      caught = await result.current.mutateAsync({ content: 'Olá' }).catch((error) => error);
    });

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(caught.payload.error).toMatchObject({ code, details });
  });

  it('never retries media errors returned in the response body', async () => {
    apiPostMock.mockResolvedValue({ error: { code: 'MEDIA_FETCH_FAILED', status: 424, details: { reason: 'EMPTY_BODY' } } });
    const { result } = renderHook(() => useSendMessage({ fallbackTicketId: 't-1' }), { wrapper });

    let response = null;
    await act(async () => {
      response = await result.current.mutateAsync({ type: 'image', mediaUrl: 'https://example.com/foto.jpg', content: '' });
    });

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(response.error.code).toBe('MEDIA_FETCH_FAILED');
  });

  it('still retries transient gateway errors', async () => {
    apiPostMock
      .mockRejectedValueOnce(apiError(502, 'BROKER_ERROR'))
      .mockResolvedValueOnce({ ticketId: 't-1', messageId: 'm-1' });
    const { result } = renderHook(() => useSendMessage({ fallbackTicketId: 't-1' }), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ content: 'Olá' });
    });

    expect(apiPostMock).toHaveBeenCalledTimes(2);
  });
});

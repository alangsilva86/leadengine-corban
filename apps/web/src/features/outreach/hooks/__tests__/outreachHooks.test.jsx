/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { api } = vi.hoisted(() => ({
  api: { fetchInstanceHealth: vi.fn(), fetchFirstMessagePreview: vi.fn() },
}));

vi.mock('../../api.js', () => api);

import { useFirstMessagePreview } from '../useFirstMessagePreview.js';
import { useInstancesHealth } from '../useInstancesHealth.js';

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('useInstancesHealth', () => {
  it('ignora a resposta lenta de uma carga anterior', async () => {
    const slow = deferred();
    api.fetchInstanceHealth.mockImplementationOnce(() => slow.promise).mockResolvedValueOnce({ firstContactsToday: 7 });

    const { result } = renderHook(() => useInstancesHealth(['i-1']));
    // Atualização manual enquanto a primeira carga ainda não respondeu.
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.byId['i-1']).toEqual({ status: 'ready', data: { firstContactsToday: 7 } });

    await act(async () => {
      slow.resolve({ firstContactsToday: 1 });
      await slow.promise;
    });
    expect(result.current.byId['i-1'].data.firstContactsToday).toBe(7);
  });

  it('tira do mapa os números que saíram da lista', async () => {
    api.fetchInstanceHealth.mockImplementation(async (id) => ({ id }));
    const { result, rerender } = renderHook(({ ids }) => useInstancesHealth(ids), { initialProps: { ids: ['a', 'b'] } });
    await waitFor(() => expect(Object.keys(result.current.byId).sort()).toEqual(['a', 'b']));
    await waitFor(() => expect(result.current.byId.b.status).toBe('ready'));

    rerender({ ids: ['a'] });
    await waitFor(() => expect(Object.keys(result.current.byId)).toEqual(['a']));
  });
});

describe('useFirstMessagePreview', () => {
  it('não mostra a prévia do contato anterior enquanto carrega a do novo', async () => {
    const second = deferred();
    api.fetchFirstMessagePreview
      .mockResolvedValueOnce({ text: 'Olá Maria', companyName: null, compliance: null })
      .mockImplementationOnce(() => second.promise);

    const { result, rerender } = renderHook(({ contactId }) => useFirstMessagePreview({ contactId }), {
      initialProps: { contactId: 'c-1' },
    });
    await waitFor(() => expect(result.current.text).toBe('Olá Maria'));

    rerender({ contactId: 'c-2' });
    await waitFor(() => expect(result.current.status).toBe('loading'));
    expect(result.current.text).toBeNull();

    await act(async () => {
      second.resolve({ text: 'Olá João', companyName: null, compliance: null });
      await second.promise;
    });
    expect(result.current.text).toBe('Olá João');
  });
});

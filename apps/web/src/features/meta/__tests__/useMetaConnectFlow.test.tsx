/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useMetaConnectFlow } from '../hooks/useMetaConnectFlow';
import { buildAsset, buildAuthorization, buildPage } from './fixtures';

const CALLBACK_ORIGIN = 'https://api.callback.test';
const LOGIN_URL = `https://www.facebook.com/v27.0/dialog/oauth?redirect_uri=${encodeURIComponent(`${CALLBACK_ORIGIN}/api/integrations/meta/oauth/callback`)}`;

const fakePopup = () => {
  const popup = {
    closed: false,
    close: vi.fn(() => {
      popup.closed = true;
    }),
    location: { replace: vi.fn(), href: '' },
    document: { title: '', body: { innerHTML: '' } },
  };
  return popup;
};

const buildApi = () => ({
  startOAuth: vi.fn().mockResolvedValue({ url: LOGIN_URL, state: 's' }),
  getAuthorizationAssets: vi.fn().mockResolvedValue(buildAuthorization()),
  connectAssets: vi.fn().mockResolvedValue({ assets: [buildAsset()], results: [{ pageId: '1001', ok: true }] }),
});

const postFromPopup = (data: unknown, origin = CALLBACK_ORIGIN, source: unknown = null) => {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source: source as Window | null }));
  });
};

describe('useMetaConnectFlow', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('abre o pop-up no clique, aceita só a mensagem da origem confiável e vai para a escolha das contas', async () => {
    const api = buildApi();
    const popup = fakePopup();
    const openPopup = vi.fn(() => popup as unknown as Window);
    const { result } = renderHook(() => useMetaConnectFlow({ api, openPopup }));

    act(() => result.current.begin('messaging'));
    await act(async () => {
      await result.current.launch();
    });

    expect(openPopup).toHaveBeenCalledWith('about:blank');
    expect(api.startOAuth).toHaveBeenCalledWith('messaging', null);
    expect(popup.location.replace).toHaveBeenCalledWith(LOGIN_URL);
    expect(result.current.state.step).toBe('waiting');
    expect(result.current.state.popup).toBe('open');

    // Origem estrangeira: ignorada.
    postFromPopup({ source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'evil' }, 'https://evil.example');
    expect(api.getAuthorizationAssets).not.toHaveBeenCalled();
    expect(result.current.state.step).toBe('waiting');

    // Mensagem de outra janela (não o pop-up que abrimos): ignorada.
    postFromPopup({ source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'other' }, CALLBACK_ORIGIN, window);
    expect(api.getAuthorizationAssets).not.toHaveBeenCalled();

    postFromPopup({ source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'auth-1', purpose: 'messaging' }, CALLBACK_ORIGIN, popup);
    await waitFor(() => expect(result.current.state.step).toBe('choose'));
    expect(api.getAuthorizationAssets).toHaveBeenCalledWith('auth-1');
    expect(popup.close).toHaveBeenCalled();
    expect(result.current.state.authorization?.pages).toHaveLength(1);

    await act(async () => {
      await result.current.submit([{ pageId: '1001', messenger: true, instagram: false, leads: false }]);
    });
    expect(api.connectAssets).toHaveBeenCalledWith('auth-1', [{ pageId: '1001', messenger: true, instagram: false, leads: false }]);
    expect(result.current.state.step).toBe('result');
  });

  it('pop-up bloqueado: oferece abrir de novo e continuar nesta aba (redirecionamento com contexto salvo)', async () => {
    const api = buildApi();
    const redirect = vi.fn();
    const openPopup = vi.fn(() => null);
    const { result } = renderHook(() => useMetaConnectFlow({ api, openPopup, redirect }));

    act(() => result.current.begin('leads', 'asset-page-1'));
    await act(async () => {
      await result.current.launch();
    });
    expect(result.current.state.popup).toBe('blocked');
    expect(result.current.state.loginUrl).toBe(LOGIN_URL);

    // "Abrir de novo" agora abre direto a URL (clique do usuário).
    act(() => result.current.reopen());
    expect(openPopup).toHaveBeenLastCalledWith(LOGIN_URL);

    await act(async () => {
      await result.current.continueInTab();
    });
    expect(redirect).toHaveBeenCalledWith(LOGIN_URL);
    const saved = JSON.parse(window.sessionStorage.getItem('leadengine:meta-connect') ?? '{}');
    expect(saved).toMatchObject({ purpose: 'leads', reconnectAssetId: 'asset-page-1' });
  });

  it('percebe quando o pop-up é fechado sem concluir', async () => {
    vi.useFakeTimers();
    const api = buildApi();
    const popup = fakePopup();
    const { result } = renderHook(() => useMetaConnectFlow({ api, openPopup: () => popup as unknown as Window, closedGraceMs: 100 }));

    act(() => result.current.begin('messaging'));
    await act(async () => {
      await result.current.launch();
    });
    expect(result.current.state.popup).toBe('open');

    popup.closed = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(result.current.state.popup).toBe('closed');
    expect(result.current.state.step).toBe('waiting');
  });

  it('mostra o erro do login com título e ação', async () => {
    const api = buildApi();
    const popup = fakePopup();
    const { result } = renderHook(() => useMetaConnectFlow({ api, openPopup: () => popup as unknown as Window }));
    act(() => result.current.begin('messaging'));
    await act(async () => {
      await result.current.launch();
    });
    postFromPopup({ source: 'leadengine-meta', type: 'meta:error', code: 'access_denied', message: 'Permissions error' }, CALLBACK_ORIGIN, popup);
    expect(result.current.state.step).toBe('error');
    expect(result.current.state.problem?.title).toBe('O login na Meta foi cancelado');
    expect(result.current.state.problem?.technical).toContain('access_denied');
  });

  it('reconectar escolhe a Página sozinho, preserva Instagram e leads e pula para o resultado', async () => {
    const api = buildApi();
    api.getAuthorizationAssets.mockResolvedValue(
      buildAuthorization({
        pages: [
          buildPage({
            availability: 'CONNECTED_HERE',
            connectedAssetId: 'asset-page-1',
            instagram: { igId: 'ig1', username: 'corban', name: null, pictureUrl: null, availability: 'CONNECTED_HERE', connectedAssetId: 'asset-ig-1' },
          }),
        ],
      }),
    );
    const assets = [
      buildAsset({ status: 'DISCONNECTED', leadsEnabled: true }),
      buildAsset({ id: 'asset-ig-1', kind: 'INSTAGRAM_ACCOUNT', externalId: 'ig1', username: 'corban' }),
    ];
    const { result } = renderHook(() => useMetaConnectFlow({ api, assets, openPopup: () => null }));

    act(() => result.current.resumeAuthorization('auth-9', 'messaging', 'asset-page-1'));
    await waitFor(() => expect(result.current.state.step).toBe('result'));
    expect(api.connectAssets).toHaveBeenCalledWith('auth-1', [{ pageId: '1001', messenger: true, instagram: true, leads: true }]);
  });

  it('reconectar sem a Página na autorização pede para revisar o acesso', async () => {
    const api = buildApi();
    api.getAuthorizationAssets.mockResolvedValue(buildAuthorization({ pages: [buildPage({ pageId: 'other', name: 'Outra' })] }));
    const { result } = renderHook(() => useMetaConnectFlow({ api, assets: [buildAsset()], openPopup: () => null }));
    act(() => result.current.resumeAuthorization('auth-1', 'messaging', 'asset-page-1'));
    await waitFor(() => expect(result.current.state.step).toBe('choose'));
    expect(result.current.state.targetMissing).toBe(true);
    expect(api.connectAssets).not.toHaveBeenCalled();
  });
});

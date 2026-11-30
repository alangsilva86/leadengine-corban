import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPatch: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
}));
vi.mock('@/lib/api.js', () => http);

import { metaApi } from '../api';

describe('metaApi', () => {
  beforeEach(() => {
    Object.values(http).forEach((fn) => fn.mockReset());
  });

  it('desembrulha { success, data } e normaliza o status', async () => {
    http.apiGet.mockResolvedValue({
      success: true,
      data: { configured: true, assets: [{ id: 'a', status: 'NEEDS_ATTENTION' }, { id: 'b', status: 'ACTIVE' }] },
    });
    const status = await metaApi.getStatus();
    expect(http.apiGet).toHaveBeenCalledWith('/api/integrations/meta/status');
    expect(status.configured).toBe(true);
    expect(status.leadsLoginAvailable).toBe(false);
    expect(status.attention).toBe(1);
  });

  it('inicia o login com propósito e reconexão opcional', async () => {
    http.apiPost.mockResolvedValue({ success: true, data: { url: 'https://facebook.com/x', state: 's' } });
    await metaApi.startOAuth('messaging');
    expect(http.apiPost).toHaveBeenLastCalledWith('/api/integrations/meta/oauth/start', { purpose: 'messaging' });
    await metaApi.startOAuth('leads', 'asset 1');
    expect(http.apiPost).toHaveBeenLastCalledWith('/api/integrations/meta/oauth/start', { purpose: 'leads', reconnectAssetId: 'asset 1' });
  });

  it('usa os caminhos do contrato e codifica os ids', async () => {
    http.apiGet.mockResolvedValue({ success: true, data: { received: true, lastEventAt: null } });
    await metaApi.listen('a/b', '2026-11-30T00:00:00.000Z');
    expect(http.apiGet).toHaveBeenCalledWith('/api/integrations/meta/assets/a%2Fb/listen?since=2026-11-30T00%3A00%3A00.000Z');

    http.apiPost.mockResolvedValue({ success: true, data: { assets: [], results: [] } });
    await metaApi.connectAssets('auth-1', [{ pageId: 'p', messenger: true, instagram: false, leads: false }]);
    expect(http.apiPost).toHaveBeenLastCalledWith('/api/integrations/meta/assets', {
      authorizationId: 'auth-1',
      selections: [{ pageId: 'p', messenger: true, instagram: false, leads: false }],
    });

    http.apiPut.mockResolvedValue({ success: true, data: { id: 'f' } });
    await metaApi.updateForm('f1', { enabled: true });
    expect(http.apiPut).toHaveBeenCalledWith('/api/integrations/meta/forms/f1', { enabled: true });

    http.apiPatch.mockResolvedValue({ success: true, data: { id: 'a' } });
    await metaApi.updateAsset('a', { queueId: null });
    expect(http.apiPatch).toHaveBeenCalledWith('/api/integrations/meta/assets/a', { queueId: null });

    http.apiDelete.mockResolvedValue({ success: true, data: null });
    await metaApi.deleteAsset('a');
    expect(http.apiDelete).toHaveBeenCalledWith('/api/integrations/meta/assets/a');
  });

  it('aceita lista de formulários como array ou { forms }, com ?refresh=1', async () => {
    http.apiGet.mockResolvedValueOnce({ success: true, data: [{ id: 'f1' }] });
    expect(await metaApi.listForms('a')).toEqual([{ id: 'f1' }]);
    http.apiGet.mockResolvedValueOnce({ success: true, data: { forms: [{ id: 'f2' }] } });
    expect(await metaApi.listForms('a', { refresh: true })).toEqual([{ id: 'f2' }]);
    expect(http.apiGet).toHaveBeenLastCalledWith('/api/integrations/meta/assets/a/forms?refresh=1');
  });

  it('completa listas ausentes na autorização', async () => {
    http.apiGet.mockResolvedValue({ success: true, data: { authorizationId: 'x', purpose: 'messaging' } });
    const result = await metaApi.getAuthorizationAssets('x');
    expect(result.pages).toEqual([]);
    expect(result.missingScopes).toEqual([]);
  });
});

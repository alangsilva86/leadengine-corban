import { afterEach, describe, expect, it, vi } from 'vitest';

describe('api buildUrl', () => {
  const originalEnv = { ...process.env };

  const importApiModule = async () => {
    vi.resetModules();
    const module = await import('../api.js');
    return module;
  };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.resetModules();
  });

  it('keeps absolute URLs intact', async () => {
    const { buildUrl } = await importApiModule();
    expect(buildUrl('https://example.com/foo')).toBe('https://example.com/foo');
  });

  it('merges absolute base with path without duplicating prefix', async () => {
    process.env.VITE_API_URL = 'https://api.example.com/api';
    const { buildUrl } = await importApiModule();
    expect(buildUrl('/api/auth/me')).toBe('https://api.example.com/api/auth/me');
  });

  it('handles relative base paths without duplicating segments', async () => {
    process.env.VITE_API_URL = '/api';
    const { buildUrl } = await importApiModule();
    const expected = new URL('/api/auth/me', window.location.origin).toString();
    expect(buildUrl('/api/auth/me')).toBe(expected);
    expect(buildUrl('auth/me')).toBe(expected);
  });
});

describe('api rate-limit buckets', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.resetModules();
  });

  const jsonResponse = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

  it('does not hold the next request after an outreach policy 429 (even with a long Retry-After)', async () => {
    vi.resetModules();
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          429,
          { success: false, error: { code: 'CONTACT_FOLLOW_UP_TOO_SOON', message: 'Aguarde', details: { retryAt: '2026-11-28T10:00:00Z' } } },
          { 'Retry-After': '259200' },
        ),
      )
      .mockResolvedValueOnce(jsonResponse(200, { success: true, data: { ok: true } }));
    const { apiPost } = await import('../api.js');

    await expect(apiPost('/api/tickets/t-1/messages', {})).rejects.toMatchObject({ status: 429 });
    const started = Date.now();
    await expect(apiPost('/api/tickets/t-1/messages', {})).resolves.toMatchObject({ success: true });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

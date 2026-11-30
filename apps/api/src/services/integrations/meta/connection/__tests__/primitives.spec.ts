import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { buildCallbackPage, escapeJsonForScript } from '../callback-page';
import { issueDeletionConfirmationCode, verifyDeletionConfirmationCode } from '../manage';
import {
  claimOAuthStateNonce,
  MetaOAuthStateError,
  OAUTH_STATE_TTL_MS,
  resetOAuthStateNonces,
  signOAuthState,
  verifyOAuthState,
} from '../oauth-state';
import { buildMetaSignedRequest, parseMetaSignedRequest } from '../signed-request';

const SECRET = 'segredo-do-app';
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

const reasonOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof MetaOAuthStateError ? error.reason : 'OTHER';
  }
  return 'OK';
};

describe('state do login na Meta', () => {
  const input = { tenantId: 't1', userId: 'u1', purpose: 'messaging' as const };

  it('assina e confere, com nonce e validade de 15 minutos', () => {
    const { state, payload } = signOAuthState({ ...input, reconnectAssetId: 'asset-9' }, { appSecret: SECRET, now: NOW });
    expect(payload.exp).toBe(NOW + OAUTH_STATE_TTL_MS);
    expect(payload.nonce.length).toBeGreaterThanOrEqual(16);
    const verified = verifyOAuthState(state, { appSecret: SECRET, now: NOW + 60_000 });
    expect(verified).toEqual(payload);
    expect(verified.reconnectAssetId).toBe('asset-9');
  });

  it('cada state tem nonce próprio', () => {
    const a = signOAuthState(input, { appSecret: SECRET, now: NOW });
    const b = signOAuthState(input, { appSecret: SECRET, now: NOW });
    expect(a.payload.nonce).not.toBe(b.payload.nonce);
  });

  it('recusa payload adulterado (outro tenant), assinatura trocada e segredo errado', () => {
    const { state } = signOAuthState(input, { appSecret: SECRET, now: NOW });
    const [encoded, signature] = state.split('.') as [string, string];
    const forged = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    forged.tenantId = 't2';
    const forgedEncoded = Buffer.from(JSON.stringify(forged)).toString('base64url');

    expect(reasonOf(() => verifyOAuthState(`${forgedEncoded}.${signature}`, { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
    expect(reasonOf(() => verifyOAuthState(`${encoded}.${signature.slice(0, -2)}AA`, { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
    expect(reasonOf(() => verifyOAuthState(state, { appSecret: 'outro', now: NOW }))).toBe('STATE_INVALID');
    expect(reasonOf(() => verifyOAuthState(`${encoded}`, { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
    expect(reasonOf(() => verifyOAuthState('', { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
    expect(reasonOf(() => verifyOAuthState(undefined, { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
  });

  it('recusa state vencido', () => {
    const { state } = signOAuthState(input, { appSecret: SECRET, now: NOW });
    expect(reasonOf(() => verifyOAuthState(state, { appSecret: SECRET, now: NOW + OAUTH_STATE_TTL_MS + 1 }))).toBe('STATE_EXPIRED');
  });

  it('recusa state assinado com validade maior que a emitida', () => {
    const payload = { ...input, nonce: 'n'.repeat(20), exp: NOW + 24 * 60 * 60 * 1000 };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = createHmac('sha256', SECRET).update(`meta-oauth-state:${encoded}`).digest('base64url');
    expect(reasonOf(() => verifyOAuthState(`${encoded}.${signature}`, { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
  });

  it('recusa campos extras ou propósito desconhecido mesmo com assinatura válida', () => {
    const payload = { ...input, purpose: 'admin', nonce: 'n'.repeat(20), exp: NOW + 1000 };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = createHmac('sha256', SECRET).update(`meta-oauth-state:${encoded}`).digest('base64url');
    expect(reasonOf(() => verifyOAuthState(`${encoded}.${signature}`, { appSecret: SECRET, now: NOW }))).toBe('STATE_INVALID');
  });

  it('nonce só pode ser usado uma vez', () => {
    resetOAuthStateNonces();
    const { payload } = signOAuthState(input, { appSecret: SECRET, now: NOW });
    expect(claimOAuthStateNonce(payload, NOW)).toBe(true);
    expect(claimOAuthStateNonce(payload, NOW)).toBe(false);
    // Depois de vencido, o registro sai da memória (o state também já não passa na verificação).
    expect(claimOAuthStateNonce(payload, payload.exp + 1)).toBe(true);
  });
});

describe('signed_request da Meta', () => {
  it('aceita assinatura válida e devolve o payload', () => {
    const signed = buildMetaSignedRequest({ user_id: '987', issued_at: 1 }, SECRET);
    expect(parseMetaSignedRequest(signed, SECRET)).toMatchObject({ user_id: '987', algorithm: 'HMAC-SHA256' });
  });

  it('recusa assinatura de outro segredo, payload trocado, algoritmo diferente e lixo', () => {
    const signed = buildMetaSignedRequest({ user_id: '987' }, SECRET);
    expect(parseMetaSignedRequest(signed, 'outro')).toBeNull();

    const [signature] = signed.split('.') as [string, string];
    const otherPayload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: '123' })).toString('base64url');
    expect(parseMetaSignedRequest(`${signature}.${otherPayload}`, SECRET)).toBeNull();

    const wrongAlgorithm = Buffer.from(JSON.stringify({ algorithm: 'none', user_id: '1' })).toString('base64url');
    const wrongSignature = createHmac('sha256', SECRET).update(wrongAlgorithm).digest('base64url');
    expect(parseMetaSignedRequest(`${wrongSignature}.${wrongAlgorithm}`, SECRET)).toBeNull();

    expect(parseMetaSignedRequest('abc', SECRET)).toBeNull();
    expect(parseMetaSignedRequest(undefined, SECRET)).toBeNull();
    expect(parseMetaSignedRequest('a.b.c', SECRET)).toBeNull();
  });
});

describe('página do callback', () => {
  it('posta só para a origem do web, com CSP por nonce e sem cache', () => {
    const page = buildCallbackPage({
      message: { source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'auth-1', purpose: 'messaging' },
      webOrigin: 'https://app.exemplo.com.br',
      redirectUrl: 'https://app.exemplo.com.br/channels/meta?authorization=auth-1',
    });
    expect(page.html).toContain('window.opener.postMessage(data.message,data.origin)');
    expect(page.html).not.toMatch(/postMessage\([^)]*['"]\*['"]/);
    expect(page.html).toContain('"origin":"https://app.exemplo.com.br"');
    expect(page.html).toContain('window.close()');
    expect(page.html).toContain('window.location.replace(data.redirect)');
    const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers['Content-Security-Policy']!)?.[1];
    expect(nonce).toBeTruthy();
    expect(page.html).toContain(`<script nonce="${nonce}">`);
    expect(page.headers['Content-Security-Policy']).toContain("default-src 'none'");
    expect(page.headers['Cache-Control']).toContain('no-store');
    expect(page.headers['Cross-Origin-Opener-Policy']).toBe('unsafe-none');
  });

  it('escapa tudo o que vem de fora', () => {
    const page = buildCallbackPage({
      message: { source: 'leadengine-meta', type: 'meta:error', code: 'X', message: '</script><script>alert(1)</script>' },
      webOrigin: 'https://app.exemplo.com.br',
      redirectUrl: 'https://app.exemplo.com.br/channels/meta?metaError=%22%3E',
    });
    expect(page.html).not.toContain('<script>alert(1)');
    expect(page.html).toContain('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(escapeJsonForScript({ a: '</script>\u2028' })).toBe('{"a":"\\u003c/script\\u003e\\u2028"}');
  });
});

describe('código de confirmação da exclusão de dados', () => {
  it('é verificável e não aceita adulteração', () => {
    const code = issueDeletionConfirmationCode(SECRET, NOW);
    expect(verifyDeletionConfirmationCode(code, SECRET)?.getTime()).toBe(NOW);
    expect(verifyDeletionConfirmationCode(code, 'outro')).toBeNull();
    expect(verifyDeletionConfirmationCode(`${code.slice(0, -1)}${code.endsWith('A') ? 'B' : 'A'}`, SECRET)).toBeNull();
    expect(verifyDeletionConfirmationCode('lixo', SECRET)).toBeNull();
  });
});

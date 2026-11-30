import { describe, expect, it } from 'vitest';

import { parseOAuthMessage, resolveTrustedOrigins } from '../lib/oauth';
import { resolveMetaProblem, resolveOAuthProblem } from '../lib/errors';

const trusted = new Set(['https://api.leadengine.test']);

describe('parseOAuthMessage', () => {
  it('aceita a mensagem da página de retorno vinda da origem da API', () => {
    const message = parseOAuthMessage(
      { origin: 'https://api.leadengine.test', source: null, data: { source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'auth-1', purpose: 'leads' } },
      trusted,
    );
    expect(message).toEqual({ source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'auth-1', purpose: 'leads' });
  });

  it('rejeita origem estrangeira mesmo com o formato certo', () => {
    expect(
      parseOAuthMessage(
        { origin: 'https://evil.example', source: null, data: { source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'x' } },
        trusted,
      ),
    ).toBeNull();
  });

  it('rejeita mensagens sem o source da integração ou de outra janela', () => {
    expect(parseOAuthMessage({ origin: 'https://api.leadengine.test', source: null, data: { type: 'meta:authorized', authorizationId: 'x' } }, trusted)).toBeNull();
    const popup = {} as Window;
    const other = {} as Window;
    expect(
      parseOAuthMessage(
        { origin: 'https://api.leadengine.test', source: other, data: { source: 'leadengine-meta', type: 'meta:authorized', authorizationId: 'x' } },
        trusted,
        popup,
      ),
    ).toBeNull();
  });

  it('normaliza o erro do login', () => {
    const message = parseOAuthMessage(
      { origin: 'https://api.leadengine.test', source: null, data: { source: 'leadengine-meta', type: 'meta:error', code: 'access_denied' } },
      trusted,
    );
    expect(message).toMatchObject({ type: 'meta:error', code: 'access_denied' });
    expect(resolveOAuthProblem('access_denied').title).toBe('O login na Meta foi cancelado');
  });
});

describe('resolveTrustedOrigins', () => {
  it('usa a origem da API e a do redirect_uri do login', () => {
    const origins = resolveTrustedOrigins(
      'https://www.facebook.com/v27.0/dialog/oauth?redirect_uri=https%3A%2F%2Fapi.prod.example%2Fapi%2Fintegrations%2Fmeta%2Foauth%2Fcallback',
      'https://api.leadengine.test/',
    );
    expect(origins.has('https://api.leadengine.test')).toBe(true);
    expect(origins.has('https://api.prod.example')).toBe(true);
    expect(origins.has('https://www.facebook.com')).toBe(false);
  });

  it('sem API absoluta (proxy), confia na própria origem do web', () => {
    const origins = resolveTrustedOrigins(null, '');
    expect(origins.has(window.location.origin)).toBe(true);
  });
});

describe('resolveMetaProblem', () => {
  it('usa o issue da API quando existe e guarda o código só nos detalhes técnicos', () => {
    const error = Object.assign(new Error('Graph error'), {
      status: 502,
      payload: {
        success: false,
        error: {
          code: 'META_SEND_FAILED',
          message: 'Graph error',
          details: { issue: { code: 'TOKEN_INVALID', title: 'A autorização da Meta expirou', action: 'Clique em Reconectar.' } },
        },
      },
    });
    const problem = resolveMetaProblem(error);
    expect(problem.title).toBe('A autorização da Meta expirou');
    expect(problem.action).toBe('Clique em Reconectar.');
    expect(problem.technical).toContain('TOKEN_INVALID');
  });
});

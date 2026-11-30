import { randomBytes } from 'node:crypto';

/**
 * Página mínima devolvida pelo callback do login (pop-up). Avisa a janela que abriu o pop-up por `postMessage` — com
 * origem de destino SEMPRE igual à do web (`webOrigin`), nunca '*' — e fecha. Sem `opener` (pop-up bloqueado, o web
 * usou redirecionamento), volta para o web pela URL de fallback.
 *
 * Tudo o que vem de fora entra como JSON num `<script type="application/json">` escapado, lido com `JSON.parse`;
 * o único script executável é fixo e autorizado por nonce no CSP.
 */

export type MetaCallbackMessage =
  | {
      source: 'leadengine-meta';
      type: 'meta:authorized';
      authorizationId: string;
      purpose: 'messaging' | 'leads';
      reconnectAssetId?: string;
    }
  | {
      source: 'leadengine-meta';
      type: 'meta:error';
      code: string;
      message: string;
      purpose?: 'messaging' | 'leads';
    };

export type MetaCallbackPage = { html: string; headers: Record<string, string> };

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!);

/** JSON seguro dentro de <script>: nada de `</script>`, `<!--`, nem separadores de linha do JS. */
export const escapeJsonForScript = (value: unknown) =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/[\u2028]/g, '\\u2028')
    .replace(/[\u2029]/g, '\\u2029');

const SCRIPT = [
  '(function(){',
  'var data=JSON.parse(document.getElementById("meta-result").textContent);',
  'var sent=false;',
  'try{if(data.origin&&window.opener&&!window.opener.closed){window.opener.postMessage(data.message,data.origin);sent=true;}}catch(e){}',
  'if(sent){window.close();return;}',
  'if(data.redirect){window.location.replace(data.redirect);}',
  '})();',
].join('');

export const buildCallbackPage = ({
  message,
  webOrigin,
  redirectUrl,
}: {
  message: MetaCallbackMessage;
  webOrigin: string | null;
  redirectUrl: string | null;
}): MetaCallbackPage => {
  const nonce = randomBytes(16).toString('base64');
  const ok = message.type === 'meta:authorized';
  const title = ok ? 'Conta da Meta conectada' : 'Não foi possível conectar';
  const text = ok ? 'Pronto! Você já pode fechar esta janela e voltar ao LeadEngine.' : message.message;
  const payload = { message, origin: webOrigin, redirect: redirectUrl };
  const link = redirectUrl
    ? `<p><a href="${escapeHtml(redirectUrl)}" rel="noopener noreferrer">Voltar ao LeadEngine</a></p>`
    : '';

  const html = [
    '<!doctype html>',
    '<html lang="pt-BR">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(title)}</title>`,
    `<style nonce="${nonce}">body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:48px 24px;color:#1f2937;text-align:center}h1{font-size:18px}p{font-size:14px;line-height:1.5}</style>`,
    '</head>',
    '<body>',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>${escapeHtml(text)}</p>`,
    link,
    `<script type="application/json" id="meta-result">${escapeJsonForScript(payload)}</script>`,
    `<script nonce="${nonce}">${SCRIPT}</script>`,
    '</body>',
    '</html>',
  ].join('');

  return {
    html,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "img-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      Pragma: 'no-cache',
      Expires: '0',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // O helmet manda `same-origin`, que cortaria o `window.opener` do pop-up; o postMessage depende dele.
      'Cross-Origin-Opener-Policy': 'unsafe-none',
    },
  };
};

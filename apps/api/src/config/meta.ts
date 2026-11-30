/**
 * Configuração da integração com a Meta (Messenger, Instagram Direct e Lead Ads). Ver docs/meta-channels.md.
 *
 * Um único app da Meta, do LeadEngine, atende todos os tenants. Sem META_APP_ID/META_APP_SECRET a integração fica
 * desligada: a API responde `configured: false` e o web mostra o estado "não configurado".
 *
 *   META_APP_ID, META_APP_SECRET          app da Meta (o segredo assina o webhook e o appsecret_proof)
 *   META_GRAPH_VERSION                    versão da Graph API (padrão v27.0)
 *   META_LOGIN_CONFIG_ID_MESSAGING        configuração do Facebook Login for Business: Páginas + Messenger + Instagram
 *   META_LOGIN_CONFIG_ID_LEADS            configuração com leads_retrieval/pages_manage_ads/ads_read (Lead Ads).
 *                                         Ausente = usa a de mensagens (que então precisa incluir as permissões de leads)
 *   META_WEBHOOK_VERIFY_TOKEN             token do desafio GET do webhook
 *   META_OAUTH_REDIRECT_URI               callback do login (padrão: API_PUBLIC_URL + /api/integrations/meta/oauth/callback)
 *   API_PUBLIC_URL                        URL pública da API
 *   FRONTEND_URL                          origem do web (primeira da lista): destino do postMessage do pop-up
 *   META_HUMAN_AGENT_ENABLED              true quando o app tem o recurso Human Agent aprovado (resposta até 7 dias)
 */

export type MetaLoginPurpose = 'messaging' | 'leads';

export type MetaConfig = {
  appId: string;
  appSecret: string;
  graphVersion: string;
  loginConfigIds: Record<MetaLoginPurpose, string | null>;
  webhookVerifyToken: string | null;
  oauthRedirectUri: string | null;
  webOrigin: string | null;
  humanAgentEnabled: boolean;
};

const read = (env: NodeJS.ProcessEnv, key: string): string | null => {
  const value = env[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
};

const stripTrailingSlash = (value: string) => value.replace(/\/+$/, '');

export const DEFAULT_META_GRAPH_VERSION = 'v27.0';

/** Lido a cada chamada (sem cache), como o secret-box: trocar variável no Railway não exige mudar código. */
export const getMetaConfig = (env: NodeJS.ProcessEnv = process.env): MetaConfig | null => {
  const appId = read(env, 'META_APP_ID');
  const appSecret = read(env, 'META_APP_SECRET');
  if (!appId || !appSecret) return null;

  const messagingConfigId = read(env, 'META_LOGIN_CONFIG_ID_MESSAGING');
  const leadsConfigId = read(env, 'META_LOGIN_CONFIG_ID_LEADS') ?? messagingConfigId;
  const apiPublicUrl = read(env, 'API_PUBLIC_URL');
  const frontendUrl = (read(env, 'FRONTEND_URL') ?? '').split(',').map((item) => item.trim()).find(Boolean) ?? null;
  const versionRaw = read(env, 'META_GRAPH_VERSION') ?? DEFAULT_META_GRAPH_VERSION;

  return {
    appId,
    appSecret,
    graphVersion: versionRaw.startsWith('v') ? versionRaw : `v${versionRaw}`,
    loginConfigIds: { messaging: messagingConfigId, leads: leadsConfigId },
    webhookVerifyToken: read(env, 'META_WEBHOOK_VERIFY_TOKEN'),
    oauthRedirectUri:
      read(env, 'META_OAUTH_REDIRECT_URI') ??
      (apiPublicUrl ? `${stripTrailingSlash(apiPublicUrl)}/api/integrations/meta/oauth/callback` : null),
    webOrigin: frontendUrl ? new URL(frontendUrl).origin : null,
    humanAgentEnabled: ['1', 'true', 'yes', 'on'].includes((read(env, 'META_HUMAN_AGENT_ENABLED') ?? '').toLowerCase()),
  };
};

export class MetaNotConfiguredError extends Error {
  public readonly code = 'META_NOT_CONFIGURED';
  public readonly status = 503;

  constructor(detail = 'A integração com a Meta não está configurada nesta instalação.') {
    super(detail);
    this.name = 'MetaNotConfiguredError';
  }
}

export const requireMetaConfig = (env: NodeJS.ProcessEnv = process.env): MetaConfig => {
  const config = getMetaConfig(env);
  if (!config) throw new MetaNotConfiguredError();
  return config;
};

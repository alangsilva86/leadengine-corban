import { randomUUID } from 'node:crypto';
import type { MetaAuthorization } from '@prisma/client';

import type { MetaConfig, MetaLoginPurpose } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { HandledError } from '../../../../utils/http-validation';
import { MetaGraphError } from '../errors';
import type { MetaGraphClient } from '../graph-client';
import { openAuthorizationToken, sealAuthorizationToken } from '../token-vault';
import type { MetaOAuthStatePayload } from './oauth-state';

/** Uma autorização (login aguardando "Escolha as contas") vale 30 minutos e é consumida uma vez. */
export const AUTHORIZATION_TTL_MS = 30 * 60 * 1000;

/** Permissões que cada configuração do Facebook Login for Business pede (docs/meta-channels.md § 3). */
export const EXPECTED_SCOPES: Record<MetaLoginPurpose, string[]> = {
  messaging: [
    'pages_show_list',
    'pages_manage_metadata',
    'pages_read_engagement',
    'pages_messaging',
    'instagram_basic',
    'instagram_manage_messages',
    'business_management',
  ],
  leads: [
    'pages_show_list',
    'pages_manage_metadata',
    'pages_read_engagement',
    'pages_manage_ads',
    'leads_retrieval',
    'ads_read',
    'business_management',
  ],
};

export const missingScopesFor = (purpose: MetaLoginPurpose, granted: string[]) =>
  EXPECTED_SCOPES[purpose].filter((scope) => !granted.includes(scope));

/** O que falta na configuração para iniciar um login (null = pronto). */
export const loginConfigProblem = (config: MetaConfig, purpose: MetaLoginPurpose): string | null => {
  if (!config.loginConfigIds[purpose]) {
    return purpose === 'leads'
      ? 'Defina META_LOGIN_CONFIG_ID_LEADS (ou META_LOGIN_CONFIG_ID_MESSAGING) no servidor.'
      : 'Defina META_LOGIN_CONFIG_ID_MESSAGING no servidor.';
  }
  if (!config.oauthRedirectUri) return 'Defina API_PUBLIC_URL ou META_OAUTH_REDIRECT_URI no servidor.';
  if (!config.webOrigin) return 'Defina FRONTEND_URL no servidor.';
  return null;
};

/** Diálogo do Facebook Login for Business (configuração por `config_id`, resposta por `code`). */
export const buildMetaLoginUrl = (config: MetaConfig, purpose: MetaLoginPurpose, state: string): string => {
  const url = new URL(`https://www.facebook.com/${config.graphVersion}/dialog/oauth`);
  url.searchParams.set('client_id', config.appId);
  url.searchParams.set('redirect_uri', config.oauthRedirectUri ?? '');
  url.searchParams.set('state', state);
  url.searchParams.set('config_id', config.loginConfigIds[purpose] ?? '');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('override_default_response_type', 'true');
  return url.toString();
};

type TokenResponse = { access_token?: string; token_type?: string; expires_in?: number };

/**
 * Troca o `code` pelo token. Em seguida tenta o token de longa duração (`fb_exchange_token`); token de usuário do
 * sistema (Login for Business) não expira e pode recusar a troca — nesse caso fica o original.
 */
export const exchangeCodeForToken = async (client: MetaGraphClient, code: string): Promise<string> => {
  const { config } = client;
  const first = await client.request<TokenResponse>('oauth/access_token', {
    query: {
      client_id: config.appId,
      client_secret: config.appSecret,
      redirect_uri: config.oauthRedirectUri ?? '',
      code,
    },
    context: 'oauth/access_token',
  });
  const shortLived = first?.access_token;
  if (!shortLived) throw new MetaGraphError(502, { message: 'A Meta não devolveu o token.', code: 1 }, 'oauth/access_token');

  try {
    const longLived = await client.request<TokenResponse>('oauth/access_token', {
      query: {
        grant_type: 'fb_exchange_token',
        client_id: config.appId,
        client_secret: config.appSecret,
        fb_exchange_token: shortLived,
      },
      context: 'oauth/fb_exchange_token',
    });
    if (longLived?.access_token) return longLived.access_token;
  } catch {
    // Esperado para token de usuário do sistema.
  }
  return shortLived;
};

const appAccessToken = (config: MetaConfig) => `${config.appId}|${config.appSecret}`;

export type DebugTokenData = {
  is_valid?: boolean;
  app_id?: string;
  user_id?: string;
  type?: string;
  expires_at?: number;
  scopes?: string[];
  error?: { code?: number; subcode?: number; message?: string };
};

export const debugToken = async (client: MetaGraphClient, inputToken: string): Promise<DebugTokenData> => {
  const response = await client.request<{ data?: DebugTokenData }>('debug_token', {
    accessToken: appAccessToken(client.config),
    query: { input_token: inputToken },
    context: 'debug_token',
  });
  return response?.data ?? {};
};

/** Permissões concedidas: `/me/permissions`; se falhar (alguns tokens de sistema), `debug_token`. */
export const fetchGrantedScopes = async (client: MetaGraphClient, token: string): Promise<string[]> => {
  try {
    const permissions = await client.request<{ data?: Array<{ permission?: string; status?: string }> }>('me/permissions', {
      accessToken: token,
      context: 'me/permissions',
    });
    const granted = (permissions?.data ?? [])
      .filter((item) => item.status === 'granted' && typeof item.permission === 'string')
      .map((item) => item.permission as string);
    if (granted.length > 0) return [...new Set(granted)].sort();
  } catch {
    // cai para o debug_token
  }
  try {
    const data = await debugToken(client, token);
    return [...new Set((data.scopes ?? []).filter((scope) => typeof scope === 'string'))].sort();
  } catch {
    return [];
  }
};

/** Portfólio do cliente (token de usuário do sistema de integração). Melhor esforço. */
const fetchLoginIdentity = async (
  client: MetaGraphClient,
  token: string
): Promise<{ clientBusinessId: string | null; metaUserId: string | null }> => {
  try {
    const me = await client.request<{ id?: string; client_business_id?: string }>('me', {
      accessToken: token,
      query: { fields: 'id,client_business_id' },
      context: 'me',
    });
    return {
      clientBusinessId: typeof me?.client_business_id === 'string' ? me.client_business_id : null,
      metaUserId: typeof me?.id === 'string' ? me.id : null,
    };
  } catch {
    // Alguns tokens de sistema recusam o campo client_business_id: tenta só o id.
    try {
      const me = await client.request<{ id?: string }>('me', { accessToken: token, query: { fields: 'id' }, context: 'me' });
      return { clientBusinessId: null, metaUserId: typeof me?.id === 'string' ? me.id : null };
    } catch {
      return { clientBusinessId: null, metaUserId: null };
    }
  }
};

/** Troca o `code`, lê as permissões e grava a autorização (token selado). */
export const createAuthorizationFromCode = async (
  client: MetaGraphClient,
  state: MetaOAuthStatePayload,
  code: string,
  now = new Date()
): Promise<MetaAuthorization> => {
  const token = await exchangeCodeForToken(client, code);
  const [grantedScopes, { clientBusinessId, metaUserId }] = await Promise.all([
    fetchGrantedScopes(client, token),
    fetchLoginIdentity(client, token),
  ]);
  const id = randomUUID();
  const authorization = await prisma.metaAuthorization.create({
    data: {
      id,
      tenantId: state.tenantId,
      userId: state.userId,
      purpose: state.purpose,
      tokenCiphertext: sealAuthorizationToken(token, id),
      grantedScopes,
      clientBusinessId,
      metaUserId,
      expiresAt: new Date(now.getTime() + AUTHORIZATION_TTL_MS),
    },
  });
  logger.info('integrations.meta.oauth.authorized', {
    tenantId: state.tenantId,
    userId: state.userId,
    purpose: state.purpose,
    authorizationId: authorization.id,
    scopes: grantedScopes.length,
  });
  return authorization;
};

const authorizationError = (status: number, code: string, message: string) => new HandledError({ status, code, message });

/**
 * Autorização do usuário logado, ainda utilizável. De outro tenant ou de outro usuário → 404 (não revela que existe).
 */
export const loadUsableAuthorization = async (
  { authorizationId, tenantId, userId }: { authorizationId: string; tenantId: string; userId: string },
  now = new Date()
): Promise<MetaAuthorization> => {
  const authorization = await prisma.metaAuthorization.findUnique({ where: { id: authorizationId } });
  if (!authorization || authorization.tenantId !== tenantId || authorization.userId !== userId) {
    throw authorizationError(404, 'META_AUTHORIZATION_NOT_FOUND', 'Login na Meta não encontrado. Conecte de novo.');
  }
  if (authorization.consumedAt) {
    throw authorizationError(409, 'META_AUTHORIZATION_CONSUMED', 'Este login na Meta já foi usado. Conecte de novo para escolher outras contas.');
  }
  if (authorization.expiresAt.getTime() <= now.getTime()) {
    throw authorizationError(410, 'META_AUTHORIZATION_EXPIRED', 'O login na Meta expirou (30 minutos). Conecte de novo.');
  }
  return authorization;
};

/** Marca a autorização como usada. Só uma requisição vence a corrida; as outras recebem 409. */
export const consumeAuthorization = async (authorization: MetaAuthorization, now = new Date()): Promise<void> => {
  const { count } = await prisma.metaAuthorization.updateMany({
    where: { id: authorization.id, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now },
  });
  if (count !== 1) {
    throw authorizationError(409, 'META_AUTHORIZATION_CONSUMED', 'Este login na Meta já foi usado. Conecte de novo para escolher outras contas.');
  }
};

export const getAuthorizationToken = (authorization: Pick<MetaAuthorization, 'id' | 'tokenCiphertext'>) =>
  openAuthorizationToken(authorization);

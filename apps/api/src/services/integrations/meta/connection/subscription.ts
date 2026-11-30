import type { MetaAsset } from '@prisma/client';

import { prisma } from '../../../../lib/prisma';
import { MetaGraphError } from '../errors';
import type { MetaGraphClient } from '../graph-client';

/**
 * Assinatura do app nos eventos de uma Página (`/{page-id}/subscribed_apps`). A assinatura é da Página e vale para o
 * Messenger, para o Instagram vinculado e para o Lead Ads: os campos são a união do que os ativos daquela Página
 * (no tenant) têm ligado.
 */

export const MESSAGING_SUBSCRIBED_FIELDS = [
  'messages',
  'messaging_postbacks',
  'messaging_referrals',
  'message_echoes',
  'message_reads',
  'message_deliveries',
  'message_reactions',
  'standby',
  'messaging_handovers',
] as const;

export const LEADS_SUBSCRIBED_FIELDS = ['leadgen'] as const;

export const subscribedFieldsFor = ({ messaging, leads }: { messaging: boolean; leads: boolean }): string[] => [
  ...(messaging ? MESSAGING_SUBSCRIBED_FIELDS : []),
  ...(leads ? LEADS_SUBSCRIBED_FIELDS : []),
];

type FlagsSource = Pick<MetaAsset, 'kind' | 'messagingEnabled' | 'leadsEnabled'>;

export const subscribedFieldsForAssets = (assets: FlagsSource[]) =>
  subscribedFieldsFor({
    messaging: assets.some((asset) => asset.messagingEnabled),
    leads: assets.some((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.leadsEnabled),
  });

/** Ativos do tenant ligados à mesma Página (a Página e o Instagram vinculado). */
export const findPageSiblings = (tenantId: string, pageId: string) =>
  prisma.metaAsset.findMany({ where: { tenantId, pageId } });

export const subscribePage = async (client: MetaGraphClient, pageId: string, pageToken: string, fields: string[]) => {
  await client.request(`${encodeURIComponent(pageId)}/subscribed_apps`, {
    method: 'POST',
    accessToken: pageToken,
    query: { subscribed_fields: fields.join(',') },
    context: 'subscribed_apps',
  });
};

export const unsubscribePage = async (client: MetaGraphClient, pageId: string, pageToken: string) => {
  await client.request(`${encodeURIComponent(pageId)}/subscribed_apps`, {
    method: 'DELETE',
    accessToken: pageToken,
    context: 'subscribed_apps',
  });
};

/** Campos que o NOSSO app tem assinados na Página; `null` quando o app não está na lista. */
export const readOurSubscription = async (
  client: MetaGraphClient,
  pageId: string,
  pageToken: string
): Promise<string[] | null> => {
  const apps = await client.paginate<{ id?: string; subscribed_fields?: string[] }>(
    `${encodeURIComponent(pageId)}/subscribed_apps`,
    { accessToken: pageToken, context: 'subscribed_apps', maxPages: 3 }
  );
  const ours = apps.find((app) => String(app?.id ?? '') === client.config.appId);
  return ours ? (ours.subscribed_fields ?? []).map(String) : null;
};

/**
 * Acesso às mensagens do Instagram ("Permitir acesso às mensagens" no app). `null` = ok; erro de permissão volta
 * classificado como IG_MESSAGES_ACCESS_OFF; outros erros (token, rede) sobem como estão.
 */
export const checkInstagramMessagingAccess = async (
  client: MetaGraphClient,
  igId: string,
  pageToken: string
): Promise<MetaGraphError | null> => {
  try {
    await client.request(`${encodeURIComponent(igId)}/conversations`, {
      accessToken: pageToken,
      query: { platform: 'instagram', limit: 1 },
      context: 'instagram/conversations',
    });
    return null;
  } catch (error) {
    if (!(error instanceof MetaGraphError)) throw error;
    if (error.category === 'PERMISSION') return error;
    throw error;
  }
};

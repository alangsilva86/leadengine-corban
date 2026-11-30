import type { MetaAssetKind } from '@prisma/client';

import type { MetaMessagingChannel } from './window';

/**
 * `ticket.metadata.meta` dos tickets de Messenger/Instagram (docs/meta-channels.md § 4):
 * { channel, assetId, assetExternalId, pageId, scopedId, username, assetName, assetUsername, assetPictureUrl, referral }.
 * `username` é o @ do CLIENTE; `asset*` são os dados do nosso ativo (Página/conta do Instagram) para o "via @conta".
 */
export type TicketMetaMetadata = {
  channel: MetaMessagingChannel;
  assetId: string;
  assetExternalId: string;
  pageId: string;
  scopedId: string;
  username: string | null;
  assetName: string | null;
  assetUsername: string | null;
  assetPictureUrl: string | null;
  referral: Record<string, unknown> | null;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const isMetaMessagingChannel = (channel: unknown): channel is MetaMessagingChannel =>
  channel === 'MESSENGER' || channel === 'INSTAGRAM';

export const channelForAssetKind = (kind: MetaAssetKind): MetaMessagingChannel =>
  kind === 'INSTAGRAM_ACCOUNT' ? 'INSTAGRAM' : 'MESSENGER';

export const channelLabel = (channel: MetaMessagingChannel) => (channel === 'INSTAGRAM' ? 'Instagram' : 'Messenger');

const readString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

export const readTicketMeta = (metadata: unknown): TicketMetaMetadata | null => {
  if (!isRecord(metadata) || !isRecord(metadata['meta'])) return null;
  const meta = metadata['meta'];
  const channel = meta['channel'];
  const assetId = readString(meta['assetId']);
  const assetExternalId = readString(meta['assetExternalId']);
  const pageId = readString(meta['pageId']);
  const scopedId = readString(meta['scopedId']);
  if (!isMetaMessagingChannel(channel) || !assetId || !assetExternalId || !pageId || !scopedId) return null;
  return {
    channel,
    assetId,
    assetExternalId,
    pageId,
    scopedId,
    username: readString(meta['username']),
    assetName: readString(meta['assetName']),
    assetUsername: readString(meta['assetUsername']),
    assetPictureUrl: readString(meta['assetPictureUrl']),
    referral: isRecord(meta['referral']) ? meta['referral'] : null,
  };
};

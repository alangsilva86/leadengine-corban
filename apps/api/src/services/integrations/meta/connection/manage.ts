import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { MetaAsset } from '@prisma/client';
import { NotFoundError } from '@ticketz/core';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { emitToTenant } from '../../../../lib/socket-registry';
import { HandledError } from '../../../../utils/http-validation';
import { MetaGraphError } from '../errors';
import type { MetaGraphClient } from '../graph-client';
import { emitMetaAssetUpdated, getAssetAccessToken, markAssetIssue } from './assets';
import { debugToken } from './oauth';
import { findPageSiblings, subscribePage, subscribedFieldsForAssets, unsubscribePage } from './subscription';

export const META_ASSET_REMOVED_EVENT = 'meta.asset.removed';

export const findTenantAsset = async (tenantId: string, assetId: string): Promise<MetaAsset> => {
  const asset = await prisma.metaAsset.findFirst({ where: { id: assetId, tenantId } });
  if (!asset) throw new NotFoundError('MetaAsset', assetId);
  return asset;
};

/** A fila precisa ser do tenant. */
export const assertQueuesBelongToTenant = async (tenantId: string, queueIds: Array<string | null | undefined>) => {
  const ids = [...new Set(queueIds.filter((id): id is string => typeof id === 'string'))];
  if (ids.length === 0) return;
  const found = await prisma.queue.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true } });
  if (found.length !== ids.length) {
    throw new HandledError({ status: 400, code: 'META_QUEUE_NOT_FOUND', message: 'Fila não encontrada nesta conta.' });
  }
};

/**
 * Ajusta a assinatura da Página ao que os ativos dela (no tenant) têm ligado. Sem nada ligado, remove o app da
 * Página (melhor esforço). `pageToken` padrão: o do primeiro ativo da Página.
 */
const syncPageSubscription = async (
  client: MetaGraphClient,
  tenantId: string,
  pageId: string,
  tokenSource: MetaAsset
): Promise<void> => {
  const siblings = await findPageSiblings(tenantId, pageId);
  const fields = subscribedFieldsForAssets(siblings);
  const token = getAssetAccessToken(tokenSource);
  if (fields.length > 0) {
    await subscribePage(client, pageId, token, fields);
  } else {
    await unsubscribePage(client, pageId, token);
  }
};

export type UpdateAssetInput = {
  messagingEnabled?: boolean | undefined;
  leadsEnabled?: boolean | undefined;
  queueId?: string | null | undefined;
};

export const updateAsset = async (
  client: MetaGraphClient,
  tenantId: string,
  assetId: string,
  input: UpdateAssetInput
): Promise<MetaAsset> => {
  const asset = await findTenantAsset(tenantId, assetId);
  if (input.leadsEnabled === true && asset.kind !== 'FACEBOOK_PAGE') {
    throw new HandledError({
      status: 400,
      code: 'META_LEADS_PAGE_ONLY',
      message: 'Lead Ads é ligado na Página do Facebook (vale também para anúncios no Instagram).',
    });
  }
  if (input.queueId !== undefined) await assertQueuesBelongToTenant(tenantId, [input.queueId]);

  const flagsChanged =
    (input.messagingEnabled !== undefined && input.messagingEnabled !== asset.messagingEnabled) ||
    (input.leadsEnabled !== undefined && input.leadsEnabled !== asset.leadsEnabled);

  let updated = await prisma.metaAsset.update({
    where: { id: asset.id },
    data: {
      ...(input.messagingEnabled !== undefined ? { messagingEnabled: input.messagingEnabled } : {}),
      ...(input.leadsEnabled !== undefined ? { leadsEnabled: input.leadsEnabled } : {}),
      ...(input.queueId !== undefined ? { queueId: input.queueId } : {}),
    },
  });

  if (flagsChanged && updated.status !== 'DISCONNECTED') {
    try {
      await syncPageSubscription(client, tenantId, updated.pageId, updated);
    } catch (error) {
      if (error instanceof MetaGraphError) {
        const marked = await markAssetIssue(updated.id, error.category === 'TOKEN_INVALID' ? error : 'WEBHOOK_UNSUBSCRIBED');
        if (marked) updated = (await prisma.metaAsset.findUnique({ where: { id: updated.id } })) ?? updated;
        logger.warn('integrations.meta.asset.subscription_sync_failed', {
          tenantId,
          assetId,
          issue: error.issue,
          details: error.toTechnicalDetails(),
        });
        return updated;
      }
      throw error;
    }
  }
  await emitMetaAssetUpdated(updated);
  return updated;
};

/**
 * Desconecta: remove o app da Página (melhor esforço — se o Instagram da mesma Página continua, só ajusta os campos),
 * apaga o ativo (formulários em cascata). Contatos, conversas e leads ficam.
 */
export const disconnectAsset = async (client: MetaGraphClient | null, tenantId: string, assetId: string): Promise<void> => {
  const asset = await findTenantAsset(tenantId, assetId);
  await prisma.metaAsset.delete({ where: { id: asset.id } });

  if (client) {
    try {
      const remaining = await findPageSiblings(tenantId, asset.pageId);
      const fields = subscribedFieldsForAssets(remaining);
      const token = getAssetAccessToken(remaining[0] ?? asset);
      if (fields.length > 0) await subscribePage(client, asset.pageId, token, fields);
      else await unsubscribePage(client, asset.pageId, token);
    } catch (error) {
      logger.warn('integrations.meta.asset.unsubscribe_failed', {
        tenantId,
        assetId,
        error: error instanceof MetaGraphError ? error.toTechnicalDetails() : error instanceof Error ? error.message : String(error),
      });
    }
  }

  logger.info('integrations.meta.asset.disconnected', { tenantId, assetId, kind: asset.kind, pageId: asset.pageId });
  emitToTenant(tenantId, META_ASSET_REMOVED_EVENT, { id: asset.id, kind: asset.kind, externalId: asset.externalId });
};

/**
 * Deauthorize (o usuário removeu o app no Facebook). O `user_id` do signed_request não está gravado nos ativos, então
 * conferimos os tokens ativos: os do mesmo usuário (ou que deixaram de valer) viram DISCONNECTED/APP_REMOVED.
 */
export const handleDeauthorize = async (client: MetaGraphClient, metaUserId: string): Promise<number> => {
  // Ativos com o id gravado no login: marcação direta, sem chamar a Meta.
  const direct = await prisma.metaAsset.findMany({ where: { metaUserId, status: { not: 'DISCONNECTED' } }, select: { id: true } });
  for (const asset of direct) {
    await markAssetIssue(asset.id, 'APP_REMOVED', { detail: 'Deauthorize recebido da Meta.' });
  }
  // Sem id gravado: confere os tokens (os do mesmo usuário, ou que deixaram de valer, viram APP_REMOVED).
  const assets = await prisma.metaAsset.findMany({
    where: { status: { not: 'DISCONNECTED' }, metaUserId: null },
    orderBy: { createdAt: 'asc' },
    take: 2000,
  });
  let marked = 0;
  for (const asset of assets) {
    let token: string;
    try {
      token = getAssetAccessToken(asset);
    } catch {
      continue;
    }
    try {
      const data = await debugToken(client, token);
      if (data.is_valid === false || (data.user_id && String(data.user_id) === metaUserId)) {
        await markAssetIssue(asset.id, 'APP_REMOVED', { detail: 'Deauthorize recebido da Meta.' });
        marked += 1;
      }
    } catch (error) {
      logger.warn('integrations.meta.deauthorize.check_failed', {
        assetId: asset.id,
        error: error instanceof MetaGraphError ? error.toTechnicalDetails() : String(error),
      });
    }
  }
  logger.info('integrations.meta.deauthorize.done', { direct: direct.length, checked: assets.length, marked });
  return marked + direct.length;
};

const DELETION_DOMAIN = 'meta-data-deletion:';

const deletionMac = (body: string, appSecret: string) =>
  createHmac('sha256', appSecret).update(`${DELETION_DOMAIN}${body}`).digest('base64url').slice(0, 22);

/** Código de confirmação verificável sem guardar estado: `<epoch-ms base36>.<aleatório>.<hmac>`. */
export const issueDeletionConfirmationCode = (appSecret: string, now = Date.now()) => {
  const body = `${now.toString(36)}.${randomBytes(9).toString('base64url')}`;
  return `${body}.${deletionMac(body, appSecret)}`;
};

export const verifyDeletionConfirmationCode = (code: unknown, appSecret: string): Date | null => {
  if (typeof code !== 'string' || code.length > 100) return null;
  const parts = code.split('.');
  if (parts.length !== 3 || !/^[0-9a-z]+$/.test(parts[0]!) || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) return null;
  const expected = Buffer.from(deletionMac(`${parts[0]}.${parts[1]}`, appSecret));
  const received = Buffer.from(parts[2]!);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  const at = Number.parseInt(parts[0]!, 36);
  return Number.isFinite(at) ? new Date(at) : null;
};

/**
 * Exclusão de dados pedida pela Meta. O `user_id` é de quem fez login no LeadEngine (o usuário do nosso cliente), não
 * do cliente final que conversou com a Página. Apagamos o que guardamos DESSA pessoa: logins pendentes e os ativos que
 * ela conectou (com os tokens). Conversas e contatos do CRM pertencem à empresa cliente e ficam.
 * Também removemos identidades sociais com esse id, por precaução (no-op quando o id é só do app).
 */
export const handleDataDeletion = async (metaUserId: string): Promise<number> => {
  const authorizations = await prisma.metaAuthorization.deleteMany({ where: { metaUserId } });
  const assets = await prisma.metaAsset.findMany({ where: { metaUserId }, select: { id: true, tenantId: true, kind: true, externalId: true } });
  if (assets.length > 0) {
    await prisma.metaAsset.deleteMany({ where: { id: { in: assets.map((asset) => asset.id) } } });
    for (const asset of assets) {
      emitToTenant(asset.tenantId, META_ASSET_REMOVED_EVENT, { id: asset.id, kind: asset.kind, externalId: asset.externalId });
    }
  }
  const identities = await prisma.contactSocialIdentity.deleteMany({ where: { scopedId: metaUserId } });
  const total = authorizations.count + assets.length + identities.count;
  logger.info('integrations.meta.data_deletion.done', {
    authorizations: authorizations.count,
    assets: assets.length,
    identities: identities.count,
  });
  return total;
};

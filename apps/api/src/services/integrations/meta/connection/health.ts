import type { MetaAsset, MetaConnectionStatus } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { classifyMetaError, META_ISSUE_COPY, MetaGraphError, type MetaIssueCode } from '../errors';
import type { MetaGraphClient } from '../graph-client';
import { IntegrationSecretsNotConfiguredError } from '../../margens/secret-box';
import { emitMetaAssetUpdated, getAssetAccessToken } from './assets';
import { debugToken } from './oauth';
import {
  checkInstagramMessagingAccess,
  findPageSiblings,
  readOurSubscription,
  subscribePage,
  subscribedFieldsForAssets,
} from './subscription';

/**
 * Verificação de saúde de um ativo (a cada 6h pelo worker e em "Verificar agora"):
 *   1. `debug_token` — o token da Página ainda vale?
 *   2. `/{page-id}/subscribed_apps` — nosso app continua assinado com os campos necessários? Se não, assina de novo;
 *      se não conseguir → WEBHOOK_UNSUBSCRIBED.
 *   3. Instagram — acesso às mensagens.
 *
 * Erro transitório (rede, limite) não muda o status. Problemas que esta verificação não enxerga (ex.: Leads Access,
 * gravado pelo Lead Ads) são mantidos quando o resto está bem.
 */

/** Códigos que esta verificação consegue confirmar ou descartar. */
const HEALTH_OWNED_CODES = new Set<string>([
  'TOKEN_INVALID',
  'PASSWORD_CHANGED',
  'APP_REMOVED',
  'PERMISSION_MISSING',
  'PAGE_ROLE_LOST',
  'IG_MESSAGES_ACCESS_OFF',
  'IG_NOT_PROFESSIONAL',
  'WEBHOOK_UNSUBSCRIBED',
  'UNKNOWN',
]);

class TransientCheckError extends Error {}

const statusForIssue = (issue: MetaIssueCode): MetaConnectionStatus =>
  META_ISSUE_COPY[issue].severity === 'NEEDS_ATTENTION' ? 'NEEDS_ATTENTION' : 'DISCONNECTED';

/** Erro da Graph → problema do ativo, ou transitório (lança TransientCheckError). */
const issueOrTransient = (error: unknown): MetaIssueCode => {
  if (error instanceof MetaGraphError) {
    if (error.category === 'TOKEN_INVALID' || error.category === 'PERMISSION') return error.issue;
  }
  throw new TransientCheckError(error instanceof Error ? error.message : String(error));
};

const tokenIssueFromDebug = (data: Awaited<ReturnType<typeof debugToken>>): MetaIssueCode | null => {
  if (data.is_valid !== false) return null;
  const classified = classifyMetaError(data.error?.code ?? 190, data.error?.subcode ?? null, data.error?.message ?? '');
  return classified.category === 'TOKEN_INVALID' ? classified.issue : 'TOKEN_INVALID';
};

const runChecks = async (client: MetaGraphClient, asset: MetaAsset): Promise<{ issue: MetaIssueCode | null; scopes: string[] | null }> => {
  let token: string;
  try {
    token = getAssetAccessToken(asset);
  } catch (error) {
    // Sem a chave do cofre no ambiente o problema é do servidor, não do ativo: não mexe no status.
    if (error instanceof IntegrationSecretsNotConfiguredError) throw error;
    // Linha que não abre (chave do cofre trocada): só reconectando.
    return { issue: 'TOKEN_INVALID', scopes: null };
  }

  let scopes: string[] | null = null;
  try {
    const data = await debugToken(client, token);
    const tokenIssue = tokenIssueFromDebug(data);
    if (tokenIssue) return { issue: tokenIssue, scopes: null };
    if (Array.isArray(data.scopes) && data.scopes.length > 0) scopes = [...new Set(data.scopes.map(String))].sort();
  } catch (error) {
    return { issue: issueOrTransient(error), scopes: null };
  }

  const siblings = await findPageSiblings(asset.tenantId, asset.pageId);
  const fields = subscribedFieldsForAssets(siblings.length ? siblings : [asset]);
  if (fields.length > 0) {
    let current: string[] | null;
    try {
      current = await readOurSubscription(client, asset.pageId, token);
    } catch (error) {
      return { issue: issueOrTransient(error), scopes };
    }
    const missing = current === null || fields.some((field) => !current!.includes(field));
    if (missing) {
      try {
        await subscribePage(client, asset.pageId, token, [...new Set([...(current ?? []), ...fields])]);
        logger.info('integrations.meta.health.resubscribed', { tenantId: asset.tenantId, assetId: asset.id, pageId: asset.pageId });
      } catch (error) {
        if (error instanceof MetaGraphError && error.category === 'TOKEN_INVALID') return { issue: error.issue, scopes };
        if (error instanceof MetaGraphError && (error.category === 'RATE_LIMIT' || error.category === 'TRANSIENT')) {
          throw new TransientCheckError(error.message);
        }
        return { issue: 'WEBHOOK_UNSUBSCRIBED', scopes };
      }
    }
  }

  if (asset.kind === 'INSTAGRAM_ACCOUNT' && asset.messagingEnabled) {
    try {
      const accessError = await checkInstagramMessagingAccess(client, asset.externalId, token);
      if (accessError) return { issue: 'IG_MESSAGES_ACCESS_OFF', scopes };
    } catch (error) {
      return { issue: issueOrTransient(error), scopes };
    }
  }

  return { issue: null, scopes };
};

/** Roda a verificação, grava o resultado e avisa o tenant quando o status muda. Devolve a linha atualizada. */
export const checkAssetHealth = async (client: MetaGraphClient, asset: MetaAsset, now = new Date()): Promise<MetaAsset> => {
  let outcome: { issue: MetaIssueCode | null; scopes: string[] | null };
  try {
    outcome = await runChecks(client, asset);
  } catch (error) {
    if (!(error instanceof TransientCheckError)) throw error;
    logger.warn('integrations.meta.health.transient', { tenantId: asset.tenantId, assetId: asset.id, error: error.message });
    return prisma.metaAsset.update({ where: { id: asset.id }, data: { lastCheckedAt: now } });
  }

  let status: MetaConnectionStatus;
  let statusCode: string | null;
  if (outcome.issue) {
    status = statusForIssue(outcome.issue);
    statusCode = outcome.issue;
  } else if (asset.statusCode && !HEALTH_OWNED_CODES.has(asset.statusCode)) {
    // Problema de outro módulo (ex.: LEADS_ACCESS_BLOCKED): esta verificação não o resolve.
    status = asset.status;
    statusCode = asset.statusCode;
  } else {
    status = 'ACTIVE';
    statusCode = null;
  }

  const changed = status !== asset.status || statusCode !== asset.statusCode;
  const updated = await prisma.metaAsset.update({
    where: { id: asset.id },
    data: {
      lastCheckedAt: now,
      ...(outcome.scopes ? { grantedScopes: outcome.scopes } : {}),
      ...(changed
        ? { status, statusCode, statusDetail: null, statusChangedAt: now }
        : {}),
    },
  });
  if (changed) {
    logger.info('integrations.meta.health.changed', {
      tenantId: asset.tenantId,
      assetId: asset.id,
      from: asset.statusCode ?? asset.status,
      to: statusCode ?? status,
    });
    await emitMetaAssetUpdated(updated);
  }
  return updated;
};

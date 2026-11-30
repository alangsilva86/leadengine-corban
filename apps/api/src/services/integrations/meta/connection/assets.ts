import type { MetaAsset, MetaAssetKind, MetaConnectionStatus } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { emitToTenant } from '../../../../lib/socket-registry';
import { describeMetaIssue, META_ISSUE_COPY, MetaGraphError, type MetaIssueCode } from '../errors';
import { openAssetLeadsToken, openAssetToken } from '../token-vault';

/**
 * Ativos da Meta (Página do Facebook / conta do Instagram): leitura, serialização para o web e marcação de problemas.
 *
 * Usado também pelos módulos de mensagens, webhook e Lead Ads (importar de `./index`):
 *   - `findAssetByExternalId(kind, externalId)` — resolve o ativo (e o tenant) de um `entry.id` do webhook;
 *   - `getAssetAccessToken(asset)` — abre o token da Página (nunca logar o retorno);
 *   - `markAssetIssue(assetId, erro | código)` — grava status/statusCode e avisa o tenant (`meta.asset.updated`).
 */

export const META_ASSET_UPDATED_EVENT = 'meta.asset.updated';

export type MetaIssueView = { code: string; title: string; action: string; helpUrl?: string };

export type MetaAssetView = {
  id: string;
  kind: MetaAssetKind;
  externalId: string;
  pageId: string;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  messagingEnabled: boolean;
  leadsEnabled: boolean;
  queueId: string | null;
  status: MetaConnectionStatus;
  issue: MetaIssueView | null;
  lastEventAt: string | null;
  lastCheckedAt: string | null;
  connectedAt: string;
  connectedBy: { id: string; name: string } | null;
  grantedScopes: string[];
};

const isMetaIssueCode = (value: string | null | undefined): value is MetaIssueCode =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(META_ISSUE_COPY, value);

/** Copy do problema gravado no ativo (sem `severity`, que é detalhe interno). */
export const issueViewFromCode = (code: string | null | undefined): MetaIssueView | null => {
  if (!code) return null;
  const { title, action, helpUrl } = describeMetaIssue(isMetaIssueCode(code) ? code : 'UNKNOWN');
  return { code, title, action, ...(helpUrl ? { helpUrl } : {}) };
};

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);

export const serializeMetaAsset = (
  asset: MetaAsset,
  connectedBy: { id: string; name: string } | null = null
): MetaAssetView => ({
  id: asset.id,
  kind: asset.kind,
  externalId: asset.externalId,
  pageId: asset.pageId,
  name: asset.name,
  username: asset.username ?? null,
  pictureUrl: asset.pictureUrl ?? null,
  messagingEnabled: asset.messagingEnabled,
  leadsEnabled: asset.leadsEnabled,
  queueId: asset.queueId ?? null,
  status: asset.status,
  issue: asset.status === 'ACTIVE' ? null : issueViewFromCode(asset.statusCode),
  lastEventAt: iso(asset.lastEventAt),
  lastCheckedAt: iso(asset.lastCheckedAt),
  connectedAt: asset.createdAt.toISOString(),
  connectedBy,
  grantedScopes: [...(asset.grantedScopes ?? [])],
});

/** Serializa vários ativos resolvendo `connectedBy` numa única consulta (restrita ao tenant de cada ativo). */
export const serializeMetaAssets = async (assets: MetaAsset[]): Promise<MetaAssetView[]> => {
  const userIds = [...new Set(assets.map((asset) => asset.connectedById).filter((id): id is string => Boolean(id)))];
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, tenantId: true } })
    : [];
  const byId = new Map(users.map((user) => [user.id, user]));
  return assets.map((asset) => {
    const user = asset.connectedById ? byId.get(asset.connectedById) : undefined;
    return serializeMetaAsset(asset, user && user.tenantId === asset.tenantId ? { id: user.id, name: user.name } : null);
  });
};

export const serializeMetaAssetWithUser = async (asset: MetaAsset): Promise<MetaAssetView> =>
  (await serializeMetaAssets([asset]))[0]!;

/** Avisa o tenant que o ativo mudou (lista de canais, faixa de alerta, faixa "desconectado" do inbox). */
export const emitMetaAssetUpdated = async (asset: MetaAsset): Promise<MetaAssetView> => {
  const view = await serializeMetaAssetWithUser(asset);
  emitToTenant(asset.tenantId, META_ASSET_UPDATED_EVENT, view);
  return view;
};

export const findAssetByExternalId = (kind: MetaAssetKind, externalId: string): Promise<MetaAsset | null> =>
  prisma.metaAsset.findUnique({ where: { kind_externalId: { kind, externalId } } });

/** Token da Página em claro. Só para chamar a Graph: nunca logar, devolver em resposta ou gravar fora do cofre. */
export const getAssetAccessToken = (asset: Pick<MetaAsset, 'kind' | 'externalId' | 'tokenCiphertext'>): string =>
  openAssetToken(asset);

/**
 * Token para Lead Ads: o do login de leads quando existe; senão o de mensagens (configuração única ou Página
 * conectada já com as permissões de leads). Mesmo cuidado: nunca logar.
 */
export const getAssetLeadsToken = (
  asset: Pick<MetaAsset, 'kind' | 'externalId' | 'tokenCiphertext'> & { leadsTokenCiphertext?: string | null }
): string =>
  asset.leadsTokenCiphertext
    ? openAssetLeadsToken({ kind: asset.kind, externalId: asset.externalId, leadsTokenCiphertext: asset.leadsTokenCiphertext })
    : openAssetToken(asset);

const statusForIssue = (issue: MetaIssueCode): MetaConnectionStatus | null => {
  const severity = META_ISSUE_COPY[issue].severity;
  if (severity === 'DISCONNECTED') return 'DISCONNECTED';
  if (severity === 'NEEDS_ATTENTION') return 'NEEDS_ATTENTION';
  return null;
};

export type MarkAssetIssueOptions = {
  /** Detalhe técnico curto (sem token). Padrão: mensagem do MetaGraphError. */
  detail?: string | null;
};

/**
 * Grava o problema no ativo e avisa o tenant. Problemas transitórios (limite de envio, janela fechada, cliente
 * indisponível, erro desconhecido) não mudam o ativo: devolvem `null` sem tocar no banco.
 *
 * Não rebaixa: um ativo DISCONNECTED não volta para NEEDS_ATTENTION por um problema mais leve.
 */
export const markAssetIssue = async (
  assetId: string,
  cause: MetaGraphError | MetaIssueCode,
  options: MarkAssetIssueOptions = {}
): Promise<MetaAssetView | null> => {
  const issue: MetaIssueCode = cause instanceof MetaGraphError ? cause.issue : cause;
  const status = statusForIssue(issue);
  if (!status) return null;

  const current = await prisma.metaAsset.findUnique({ where: { id: assetId } });
  if (!current) return null;
  if (current.status === 'DISCONNECTED' && status === 'NEEDS_ATTENTION') return serializeMetaAssetWithUser(current);

  const detailSource = options.detail ?? (cause instanceof MetaGraphError ? cause.message : null);
  const detail = detailSource ? detailSource.slice(0, 500) : null;
  const changed = current.status !== status || current.statusCode !== issue;
  const updated = await prisma.metaAsset.update({
    where: { id: assetId },
    data: {
      status,
      statusCode: issue,
      statusDetail: detail,
      ...(changed ? { statusChangedAt: new Date() } : {}),
    },
  });
  if (changed) {
    logger.warn('integrations.meta.asset.issue', {
      tenantId: updated.tenantId,
      assetId,
      kind: updated.kind,
      status,
      issue,
    });
  }
  return emitMetaAssetUpdated(updated);
};

/** Volta o ativo para ACTIVE (quando um problema some), avisando o tenant se mudou. */
export const markAssetActive = async (assetId: string): Promise<MetaAssetView | null> => {
  const current = await prisma.metaAsset.findUnique({ where: { id: assetId } });
  if (!current) return null;
  if (current.status === 'ACTIVE' && !current.statusCode) return serializeMetaAssetWithUser(current);
  const updated = await prisma.metaAsset.update({
    where: { id: assetId },
    data: { status: 'ACTIVE', statusCode: null, statusDetail: null, statusChangedAt: new Date() },
  });
  return emitMetaAssetUpdated(updated);
};

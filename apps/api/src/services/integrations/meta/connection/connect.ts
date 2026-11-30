import { Prisma, type MetaAsset, type MetaAuthorization, type MetaConnectionStatus } from '@prisma/client';

import type { MetaLoginPurpose } from '../../../../config/meta';
import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { MetaGraphError, type MetaIssueCode } from '../errors';
import type { MetaGraphClient } from '../graph-client';
import { sealAssetLeadsToken, sealAssetToken } from '../token-vault';
import { emitMetaAssetUpdated, issueViewFromCode, type MetaAssetView, type MetaIssueView } from './assets';
import { discoverPages, hasRequiredRole, loadExistingAssets, type DiscoveredPage } from './discovery';
import { consumeAuthorization, getAuthorizationToken } from './oauth';
import { checkInstagramMessagingAccess, subscribePage, subscribedFieldsFor } from './subscription';

/**
 * "Escolha as contas": conecta (ou reconecta) as Páginas e os Instagrams marcados.
 *
 * Reconectar (ativo já CONNECTED_HERE) só troca token, escopos, nome/foto e volta o status para ACTIVE: fila,
 * formulários e o que já estava ligado continuam (as caixas marcadas só LIGAM recursos; desligar é pelo PATCH).
 * Página/Instagram de outro tenant é recusado — nunca tomamos um ativo em silêncio.
 */

export type ConnectSelection = {
  pageId: string;
  messenger: boolean;
  instagram: boolean;
  leads: boolean;
  queueId?: string | null | undefined;
};

export type ConnectResult = { pageId: string; ok: boolean; issue?: MetaIssueView };

/** Problemas da tela de escolha que não são estados de um ativo (não vão para MetaAsset.statusCode). */
export const CONNECT_ISSUE_COPY = {
  CONNECTED_ELSEWHERE: {
    title: 'Já conectada em outra conta do LeadEngine',
    action: 'Desconecte na outra conta do LeadEngine antes de conectar aqui.',
  },
  INSUFFICIENT_ROLE: {
    title: 'Sua função nesta Página não permite conectar',
    action: 'Peça a quem administra a Página para conectar, ou para dar a você acesso total ou de mensagens/anúncios.',
  },
  PAGE_NOT_FOUND: {
    title: 'Esta Página não apareceu no login da Meta',
    action: 'Clique em Revisar acesso na Meta e marque a Página na lista.',
  },
  IG_NOT_LINKED: {
    title: 'Esta Página não tem uma conta profissional do Instagram vinculada',
    action: 'No Instagram, mude para conta comercial ou de criador e vincule-a à Página do Facebook.',
  },
} as const;

type ConnectIssueCode = keyof typeof CONNECT_ISSUE_COPY;

class ConnectRefusal extends Error {
  constructor(public readonly issue: MetaIssueView) {
    super(issue.code);
  }
}

const refuse = (code: ConnectIssueCode): never => {
  throw new ConnectRefusal({ code, ...CONNECT_ISSUE_COPY[code] });
};

const issueFromError = (error: unknown): MetaIssueView => {
  if (error instanceof ConnectRefusal) return error.issue;
  if (error instanceof MetaGraphError) return issueViewFromCode(error.issue)!;
  return issueViewFromCode('UNKNOWN')!;
};

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

type ConnectContext = {
  client: MetaGraphClient;
  tenantId: string;
  userId: string;
  purpose: MetaLoginPurpose;
  grantedScopes: string[];
  metaUserId: string | null;
  now: Date;
};

type AssetWrite = {
  kind: MetaAsset['kind'];
  externalId: string;
  pageId: string;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  token: string;
  messagingEnabled: boolean;
  leadsEnabled: boolean;
  queueId: string | null;
  issue: MetaIssueCode | null;
};

const statusFor = (issue: MetaIssueCode | null): MetaConnectionStatus =>
  issue === null ? 'ACTIVE' : issue === 'IG_MESSAGES_ACCESS_OFF' ? 'NEEDS_ATTENTION' : 'DISCONNECTED';

const upsertAsset = async (ctx: ConnectContext, existing: MetaAsset | undefined, write: AssetWrite): Promise<MetaAsset> => {
  const status = statusFor(write.issue);
  // Cada login guarda o token no seu lugar: o de leads nunca substitui o de mensagens de uma Página já conectada
  // (ele pode vir sem pages_messaging), e o de mensagens não apaga o de leads. Escopos somam.
  const sealed = sealAssetToken(write.token, write.kind, write.externalId);
  const tokens =
    ctx.purpose === 'leads'
      ? {
          ...(existing ? {} : { tokenCiphertext: sealed }),
          leadsTokenCiphertext: sealAssetLeadsToken(write.token, write.kind, write.externalId),
        }
      : { tokenCiphertext: sealed };
  const common = {
    name: write.name,
    username: write.username,
    pictureUrl: write.pictureUrl,
    ...tokens,
    ...(ctx.metaUserId ? { metaUserId: ctx.metaUserId } : {}),
    grantedScopes: [...new Set([...(existing?.grantedScopes ?? []), ...ctx.grantedScopes])].sort(),
    status,
    statusCode: write.issue,
    statusDetail: null,
    lastCheckedAt: ctx.now,
    connectedById: ctx.userId,
  };
  if (existing) {
    const changed = existing.status !== status || existing.statusCode !== write.issue;
    return prisma.metaAsset.update({
      where: { id: existing.id },
      data: {
        ...common,
        pageId: write.pageId,
        // Reconectar só liga; nunca desliga nem troca a fila.
        messagingEnabled: existing.messagingEnabled || write.messagingEnabled,
        leadsEnabled: existing.leadsEnabled || write.leadsEnabled,
        ...(changed ? { statusChangedAt: ctx.now } : {}),
      },
    });
  }
  return prisma.metaAsset.create({
    data: {
      ...common,
      tokenCiphertext: sealed,
      tenantId: ctx.tenantId,
      kind: write.kind,
      externalId: write.externalId,
      pageId: write.pageId,
      messagingEnabled: write.messagingEnabled,
      leadsEnabled: write.leadsEnabled,
      queueId: write.queueId,
      statusChangedAt: ctx.now,
    },
  });
};

const connectPage = async (
  ctx: ConnectContext,
  page: DiscoveredPage | undefined,
  selection: ConnectSelection,
  others: Awaited<ReturnType<typeof loadExistingAssets>>
): Promise<{ assets: MetaAsset[]; issue?: MetaIssueView }> => {
  if (!page) return refuse('PAGE_NOT_FOUND');
  if (selection.instagram && !page.instagram) refuse('IG_NOT_LINKED');

  const otherPage = others.page.get(page.pageId);
  const otherIg = page.instagram ? others.instagram.get(page.instagram.igId) : undefined;
  const wantsPage = selection.messenger || selection.leads;
  if ((wantsPage && otherPage && otherPage.tenantId !== ctx.tenantId) || (selection.instagram && otherIg && otherIg.tenantId !== ctx.tenantId)) {
    refuse('CONNECTED_ELSEWHERE');
  }

  const needsMessaging = selection.messenger || selection.instagram;
  if (!page.accessToken || (needsMessaging && !hasRequiredRole(page, 'messaging')) || (selection.leads && !hasRequiredRole(page, 'leads'))) {
    refuse('INSUFFICIENT_ROLE');
  }
  const pageToken = page.accessToken!;

  // Linhas deste tenant (completas) para a Página: reconexão preserva fila e o que estava ligado.
  const siblings = await prisma.metaAsset.findMany({ where: { tenantId: ctx.tenantId, pageId: page.pageId } });
  const pageRow = siblings.find((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.externalId === page.pageId);
  const igRow = page.instagram
    ? siblings.find((asset) => asset.kind === 'INSTAGRAM_ACCOUNT' && asset.externalId === page.instagram!.igId)
    : undefined;

  const pageFinal =
    wantsPage || pageRow
      ? {
          messagingEnabled: selection.messenger || Boolean(pageRow?.messagingEnabled),
          leadsEnabled: selection.leads || Boolean(pageRow?.leadsEnabled),
        }
      : null;
  const igFinal =
    page.instagram && (selection.instagram || igRow)
      ? { messagingEnabled: selection.instagram || Boolean(igRow?.messagingEnabled) }
      : null;

  const fields = subscribedFieldsFor({
    messaging: Boolean(pageFinal?.messagingEnabled || igFinal?.messagingEnabled),
    leads: Boolean(pageFinal?.leadsEnabled),
  });
  if (fields.length > 0) await subscribePage(ctx.client, page.pageId, pageToken, fields);

  let igIssue: MetaIssueCode | null = null;
  if (igFinal?.messagingEnabled && page.instagram) {
    const accessError = await checkInstagramMessagingAccess(ctx.client, page.instagram.igId, pageToken);
    if (accessError) igIssue = 'IG_MESSAGES_ACCESS_OFF';
  }

  const assets: MetaAsset[] = [];
  const queueId = selection.queueId ?? null;
  try {
    if (pageFinal) {
      assets.push(
        await upsertAsset(ctx, pageRow, {
          kind: 'FACEBOOK_PAGE',
          externalId: page.pageId,
          pageId: page.pageId,
          name: page.name,
          username: null,
          pictureUrl: page.pictureUrl,
          token: pageToken,
          ...pageFinal,
          queueId,
          issue: null,
        })
      );
    }
    if (igFinal && page.instagram) {
      assets.push(
        await upsertAsset(ctx, igRow, {
          kind: 'INSTAGRAM_ACCOUNT',
          externalId: page.instagram.igId,
          pageId: page.pageId,
          name: page.instagram.name ?? page.instagram.username,
          username: page.instagram.username,
          pictureUrl: page.instagram.pictureUrl,
          token: pageToken,
          messagingEnabled: igFinal.messagingEnabled,
          leadsEnabled: false,
          queueId,
          issue: igIssue,
        })
      );
    }
  } catch (error) {
    // Outro tenant conectou no meio do caminho (`externalId` é único na plataforma).
    if (isUniqueViolation(error)) {
      return { assets, issue: { code: 'CONNECTED_ELSEWHERE', ...CONNECT_ISSUE_COPY.CONNECTED_ELSEWHERE } };
    }
    throw error;
  }

  return { assets, ...(igIssue ? { issue: issueViewFromCode(igIssue)! } : {}) };
};

/**
 * O módulo de leads depende deste (tokens, problemas do ativo), então registra aqui a reconciliação em vez de ser
 * importado — sem ciclo de módulos.
 */
type LeadsReconnectHandler = (assetIds: string[], now: Date) => Promise<unknown>;
let leadsReconnectHandler: LeadsReconnectHandler | null = null;
export const setLeadsReconnectHandler = (handler: LeadsReconnectHandler | null) => {
  leadsReconnectHandler = handler;
};

export const connectSelections = async (input: {
  client: MetaGraphClient;
  authorization: MetaAuthorization;
  selections: ConnectSelection[];
  now?: Date;
}): Promise<{ assets: MetaAssetView[]; results: ConnectResult[] }> => {
  const { client, authorization, selections } = input;
  const now = input.now ?? new Date();
  const token = getAuthorizationToken(authorization);
  // Consome antes de agir: dois envios simultâneos não conectam duas vezes.
  await consumeAuthorization(authorization, now);

  const pages = await discoverPages(client, token);
  const byId = new Map(pages.map((page) => [page.pageId, page]));
  const others = await loadExistingAssets(pages);
  const ctx: ConnectContext = {
    client,
    tenantId: authorization.tenantId,
    userId: authorization.userId,
    purpose: authorization.purpose === 'leads' ? 'leads' : 'messaging',
    grantedScopes: authorization.grantedScopes,
    metaUserId: authorization.metaUserId ?? null,
    now,
  };

  const connected: MetaAsset[] = [];
  const results: ConnectResult[] = [];
  for (const selection of selections) {
    try {
      const outcome = await connectPage(ctx, byId.get(selection.pageId), selection, others);
      connected.push(...outcome.assets);
      const ok = outcome.assets.length > 0;
      results.push({ pageId: selection.pageId, ok, ...(outcome.issue ? { issue: outcome.issue } : {}) });
    } catch (error) {
      const issue = issueFromError(error);
      if (!(error instanceof ConnectRefusal) && !(error instanceof MetaGraphError)) {
        logger.error('integrations.meta.connect.failed', {
          tenantId: ctx.tenantId,
          pageId: selection.pageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      results.push({ pageId: selection.pageId, ok: false, issue });
    }
  }

  const assets: MetaAssetView[] = [];
  for (const asset of connected) assets.push(await emitMetaAssetUpdated(asset));
  // Reconectar/liberar leads recupera o que chegou enquanto a Página estava sem acesso (spec §2.11). Em segundo plano;
  // falha só vai para o log.
  const leadPages = connected.filter((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.leadsEnabled).map((asset) => asset.id);
  if (leadPages.length > 0 && leadsReconnectHandler) {
    void leadsReconnectHandler(leadPages, now).catch((error: unknown) =>
      logger.warn('integrations.meta.connect.reconcile_failed', { error: error instanceof Error ? error.name : 'Error' })
    );
  }
  logger.info('integrations.meta.connect.done', {
    tenantId: ctx.tenantId,
    authorizationId: authorization.id,
    purpose: ctx.purpose,
    connected: assets.length,
    failed: results.filter((result) => !result.ok).length,
  });
  return { assets, results };
};

import type { MetaAsset } from '@prisma/client';

import type { MetaLoginPurpose } from '../../../../config/meta';
import { prisma } from '../../../../lib/prisma';
import type { MetaGraphClient } from '../graph-client';

/**
 * Descoberta das Páginas (e do Instagram vinculado) que um login na Meta alcança, e disponibilidade de cada uma para
 * este tenant. Tokens de Página ficam só no servidor: `DiscoveredPage.accessToken` nunca vai para resposta.
 */

const IG_FIELDS = 'instagram_business_account{id,username,name,profile_picture_url}';
const PAGE_FIELDS = `id,name,picture{url},category,tasks,access_token,${IG_FIELDS}`;
const BUSINESS_PAGE_FIELDS = `id,name,picture{url},category,access_token,${IG_FIELDS}`;

type GraphPage = {
  id?: string;
  name?: string;
  picture?: { data?: { url?: string } };
  category?: string;
  tasks?: string[];
  access_token?: string;
  instagram_business_account?: { id?: string; username?: string; name?: string; profile_picture_url?: string };
};

export type DiscoveredInstagram = {
  igId: string;
  username: string;
  name: string | null;
  pictureUrl: string | null;
};

export type DiscoveredPage = {
  pageId: string;
  name: string;
  pictureUrl: string | null;
  category: string | null;
  /** `null` quando a Meta não informa (Páginas lidas pelo portfólio com token de usuário do sistema). */
  tasks: string[] | null;
  accessToken: string | null;
  instagram: DiscoveredInstagram | null;
};

const normalizePage = (raw: GraphPage): DiscoveredPage | null => {
  if (!raw?.id) return null;
  const ig = raw.instagram_business_account;
  return {
    pageId: String(raw.id),
    name: raw.name ?? String(raw.id),
    pictureUrl: raw.picture?.data?.url ?? null,
    category: raw.category ?? null,
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map((task) => String(task).toUpperCase()) : null,
    accessToken: raw.access_token ?? null,
    instagram: ig?.id
      ? {
          igId: String(ig.id),
          username: ig.username ?? String(ig.id),
          name: ig.name ?? null,
          pictureUrl: ig.profile_picture_url ?? null,
        }
      : null,
  };
};

/**
 * `/me/accounts`; quando vazio (token de usuário do sistema de um portfólio), também `/me/businesses` →
 * `owned_pages` e `client_pages` — melhor esforço, um erro num portfólio não derruba a lista.
 */
export const discoverPages = async (client: MetaGraphClient, userToken: string): Promise<DiscoveredPage[]> => {
  const byId = new Map<string, DiscoveredPage>();
  const add = (raw: GraphPage) => {
    const page = normalizePage(raw);
    if (!page) return;
    const existing = byId.get(page.pageId);
    // Preferimos a versão com tarefas e token (a de /me/accounts).
    if (!existing || (!existing.accessToken && page.accessToken) || (existing.tasks === null && page.tasks !== null)) {
      byId.set(page.pageId, { ...page, instagram: page.instagram ?? existing?.instagram ?? null });
    }
  };

  const accounts = await client.paginate<GraphPage>('me/accounts', {
    accessToken: userToken,
    query: { fields: PAGE_FIELDS, limit: 100 },
    context: 'me/accounts',
    maxPages: 10,
  });
  accounts.forEach(add);

  if (byId.size === 0) {
    let businesses: Array<{ id?: string }> = [];
    try {
      businesses = await client.paginate<{ id?: string }>('me/businesses', {
        accessToken: userToken,
        query: { fields: 'id,name', limit: 100 },
        context: 'me/businesses',
        maxPages: 5,
      });
    } catch {
      businesses = [];
    }
    for (const business of businesses.slice(0, 20)) {
      if (!business?.id) continue;
      for (const edge of ['owned_pages', 'client_pages'] as const) {
        try {
          const pages = await client.paginate<GraphPage>(`${business.id}/${edge}`, {
            accessToken: userToken,
            query: { fields: BUSINESS_PAGE_FIELDS, limit: 100 },
            context: edge,
            maxPages: 10,
          });
          pages.forEach(add);
        } catch {
          // sem acesso a este edge/portfólio
        }
      }
    }
  }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
};

const MESSAGING_TASKS = ['MESSAGING', 'MODERATE', 'MANAGE'];
const LEADS_TASKS = ['ADVERTISE', 'MANAGE'];

/**
 * A função na Página permite o propósito? Sem `tasks` (portfólio via usuário do sistema), basta a Meta ter entregado
 * o token da Página — o ativo foi atribuído ao usuário do sistema com controle total ou parcial.
 */
export const hasRequiredRole = (page: Pick<DiscoveredPage, 'tasks' | 'accessToken'>, purpose: MetaLoginPurpose): boolean => {
  if (!page.accessToken) return false;
  if (page.tasks === null) return true;
  const needed = purpose === 'leads' ? LEADS_TASKS : MESSAGING_TASKS;
  return page.tasks.some((task) => needed.includes(task));
};

export type AssetAvailability = 'AVAILABLE' | 'CONNECTED_HERE' | 'CONNECTED_ELSEWHERE';
export type PageAvailability = AssetAvailability | 'INSUFFICIENT_ROLE';

export type MetaAuthorizationAssetsPage = {
  pageId: string;
  name: string;
  pictureUrl: string | null;
  category: string | null;
  canConnect: boolean;
  availability: PageAvailability;
  connectedAssetId: string | null;
  instagram: null | {
    igId: string;
    username: string;
    name: string | null;
    pictureUrl: string | null;
    availability: AssetAvailability;
    connectedAssetId: string | null;
  };
};

export type MetaAuthorizationAssets = {
  authorizationId: string;
  purpose: MetaLoginPurpose;
  grantedScopes: string[];
  missingScopes: string[];
  pages: MetaAuthorizationAssetsPage[];
};

type ExistingAsset = Pick<MetaAsset, 'id' | 'tenantId' | 'kind' | 'externalId'>;

const availabilityOf = (existing: ExistingAsset | undefined, tenantId: string): AssetAvailability => {
  if (!existing) return 'AVAILABLE';
  return existing.tenantId === tenantId ? 'CONNECTED_HERE' : 'CONNECTED_ELSEWHERE';
};

/** Ativos já conectados (em qualquer tenant) para as Páginas/Instagrams descobertos. */
export const loadExistingAssets = async (pages: DiscoveredPage[]) => {
  const pageIds = pages.map((page) => page.pageId);
  const igIds = pages.map((page) => page.instagram?.igId).filter((id): id is string => Boolean(id));
  const assets: ExistingAsset[] =
    pageIds.length + igIds.length === 0
      ? []
      : await prisma.metaAsset.findMany({
          where: {
            OR: [
              { kind: 'FACEBOOK_PAGE', externalId: { in: pageIds } },
              ...(igIds.length ? [{ kind: 'INSTAGRAM_ACCOUNT' as const, externalId: { in: igIds } }] : []),
            ],
          },
          select: { id: true, tenantId: true, kind: true, externalId: true },
        });
  return {
    page: new Map(assets.filter((a) => a.kind === 'FACEBOOK_PAGE').map((a) => [a.externalId, a])),
    instagram: new Map(assets.filter((a) => a.kind === 'INSTAGRAM_ACCOUNT').map((a) => [a.externalId, a])),
  };
};

/**
 * Disponibilidade de cada Página. Ordem: outra conta do LeadEngine (nunca tomamos) › função insuficiente › já
 * conectada aqui (reconectar) › disponível. Ativo de outro tenant não expõe o id.
 */
export const buildAuthorizationAssets = async (input: {
  authorizationId: string;
  purpose: MetaLoginPurpose;
  tenantId: string;
  grantedScopes: string[];
  missingScopes: string[];
  pages: DiscoveredPage[];
}): Promise<MetaAuthorizationAssets> => {
  const existing = await loadExistingAssets(input.pages);
  return {
    authorizationId: input.authorizationId,
    purpose: input.purpose,
    grantedScopes: input.grantedScopes,
    missingScopes: input.missingScopes,
    pages: input.pages.map((page) => {
      const pageAsset = existing.page.get(page.pageId);
      const assetAvailability = availabilityOf(pageAsset, input.tenantId);
      const roleOk = hasRequiredRole(page, input.purpose);
      const availability: PageAvailability =
        assetAvailability === 'CONNECTED_ELSEWHERE' ? assetAvailability : roleOk ? assetAvailability : 'INSUFFICIENT_ROLE';
      const igAsset = page.instagram ? existing.instagram.get(page.instagram.igId) : undefined;
      const igAvailability = availabilityOf(igAsset, input.tenantId);
      return {
        pageId: page.pageId,
        name: page.name,
        pictureUrl: page.pictureUrl,
        category: page.category,
        canConnect: roleOk && assetAvailability !== 'CONNECTED_ELSEWHERE',
        availability,
        connectedAssetId: assetAvailability === 'CONNECTED_HERE' ? pageAsset!.id : null,
        instagram: page.instagram
          ? {
              igId: page.instagram.igId,
              username: page.instagram.username,
              name: page.instagram.name,
              pictureUrl: page.instagram.pictureUrl,
              availability: igAvailability,
              connectedAssetId: igAvailability === 'CONNECTED_HERE' ? igAsset!.id : null,
            }
          : null,
      };
    }),
  };
};

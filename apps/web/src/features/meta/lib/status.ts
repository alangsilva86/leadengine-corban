import type { Tone } from '@/lib/tones';

import type { MetaAssetStatus, MetaAssetView } from '../types';

export const ASSET_STATUS: Record<MetaAssetStatus, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'Conectado', tone: 'success' },
  NEEDS_ATTENTION: { label: 'Atenção necessária', tone: 'warning' },
  DISCONNECTED: { label: 'Desconectado', tone: 'danger' },
};

export const getAssetStatus = (status: MetaAssetStatus | string | null | undefined) =>
  ASSET_STATUS[(status as MetaAssetStatus) ?? 'DISCONNECTED'] ?? ASSET_STATUS.DISCONNECTED;

/** Página com o Instagram vinculado, como o cliente enxerga ("um cartão por Página"). */
export type MetaPageGroup = {
  pageId: string;
  page: MetaAssetView | null;
  instagram: MetaAssetView | null;
  assets: MetaAssetView[];
  name: string;
  pictureUrl: string | null;
  /** Pior status entre os ativos do grupo. */
  status: MetaAssetStatus;
};

const STATUS_RANK: Record<MetaAssetStatus, number> = { ACTIVE: 0, NEEDS_ATTENTION: 1, DISCONNECTED: 2 };

export const worstStatus = (assets: MetaAssetView[]): MetaAssetStatus =>
  assets.reduce<MetaAssetStatus>(
    (worst, asset) => (STATUS_RANK[asset.status] > STATUS_RANK[worst] ? asset.status : worst),
    'ACTIVE',
  );

export const groupAssetsByPage = (assets: MetaAssetView[]): MetaPageGroup[] => {
  const groups = new Map<string, MetaAssetView[]>();
  for (const asset of assets) {
    const key = asset.pageId || asset.externalId;
    groups.set(key, [...(groups.get(key) ?? []), asset]);
  }
  return Array.from(groups.entries())
    .map(([pageId, items]) => {
      const page = items.find((item) => item.kind === 'FACEBOOK_PAGE') ?? null;
      const instagram = items.find((item) => item.kind === 'INSTAGRAM_ACCOUNT') ?? null;
      const head = (page ?? instagram ?? items[0]) as MetaAssetView;
      return {
        pageId,
        page,
        instagram,
        assets: items,
        name: head.name,
        pictureUrl: page?.pictureUrl ?? instagram?.pictureUrl ?? null,
        status: worstStatus(items),
      };
    })
    .sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || a.name.localeCompare(b.name, 'pt-BR'));
};

export const hasLeadsScope = (asset: MetaAssetView) => asset.grantedScopes.includes('leads_retrieval');

/** Uma ou várias: "1 integração precisa de atenção" / "2 integrações precisam de atenção". */
export const attentionLabel = (count: number) =>
  count === 1 ? '1 integração precisa de atenção' : `${count} integrações precisam de atenção`;

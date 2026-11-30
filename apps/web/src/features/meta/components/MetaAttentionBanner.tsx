import { AlertTriangle, ArrowRight } from 'lucide-react';
import { Link } from 'react-router-dom';

import { attentionLabel } from '../lib/status';
import type { MetaAssetView } from '../types';

type MetaAttentionBannerProps = { assets: MetaAssetView[]; onResolve?: () => void; to?: string };

/** Faixa no topo do hub de Canais quando algum ativo da Meta não está ACTIVE. */
export const MetaAttentionBanner = ({ assets, onResolve, to = '/channels/meta' }: MetaAttentionBannerProps) => {
  const pending = assets.filter((asset) => asset.status !== 'ACTIVE');
  const first = pending[0];
  if (!first) return null;
  const detail = pending.length === 1 && first.issue ? `${first.name}: ${first.issue.title}` : null;
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-lg border border-[var(--tone-warning-border)] bg-warning-soft px-4 py-3 text-sm text-warning-soft-foreground sm:flex-row sm:items-center"
    >
      <AlertTriangle aria-hidden="true" className="hidden size-4 shrink-0 sm:block" />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{attentionLabel(pending.length)}</span>
        {detail ? <span className="text-foreground/80"> · {detail}</span> : null}
      </p>
      <Link
        to={`${to}?focus=${encodeURIComponent(first.id)}`}
        onClick={onResolve}
        className="inline-flex items-center gap-1 self-start whitespace-nowrap rounded-sm font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:self-auto"
      >
        Resolver
        <ArrowRight aria-hidden="true" className="size-4" />
      </Link>
    </div>
  );
};

export default MetaAttentionBanner;

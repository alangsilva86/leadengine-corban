import { Unplug } from 'lucide-react';
import { Button } from '@/components/ui/button.jsx';
import { cn } from '@/lib/utils.js';
import { CHANNEL_LABELS } from '../../../utils/metaChannel.js';

/**
 * Faixa no topo da conversa quando a Página/conta do Instagram deste ticket foi desconectada
 * (status DISCONNECTED em GET /meta/status ou no evento `meta.asset.updated`).
 * Atendentes: pedir a um administrador. Administradores: atalho "Resolver" para Canais → Facebook e Instagram.
 */
export const MetaAssetBanner = ({ asset, channel, isAdmin = false, className }) => {
  if (!asset || asset.status !== 'DISCONNECTED') return null;
  const channelLabel = CHANNEL_LABELS[channel] ?? 'Canal';
  const issueTitle = typeof asset.issue?.title === 'string' && asset.issue.title.trim() ? asset.issue.title.trim().replace(/[.!]+$/, '') : null;

  return (
    <div
      role="status"
      data-testid="meta-asset-banner"
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground sm:px-4',
        className,
      )}
    >
      <Unplug className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{channelLabel} desconectado.</span> Mensagens novas não estão chegando.
        {isAdmin ? (issueTitle ? ` ${issueTitle}.` : '') : ' Avise um administrador.'}
      </p>
      {isAdmin ? (
        <Button asChild type="button" size="xs" variant="outline">
          <a href="/channels/meta">Resolver</a>
        </Button>
      ) : null}
    </div>
  );
};

export default MetaAssetBanner;

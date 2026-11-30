import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, Eye, Plus, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import { ErrorState, PageHeader } from '@/components/page';
import { Button } from '@/components/ui/button.jsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui-kit';
import { cn } from '@/lib/utils.js';

import MetaAssetsList, { DisconnectPageDialog, type AssetGroupAction } from '../components/MetaAssetsList';
import { MetaEmptyState, MetaListSkeleton, MetaNotConfigured } from '../components/MetaStates';
import ConnectMetaSheet from '../components/connect/ConnectMetaSheet';
import useAssetMutations from '../hooks/useAssetMutations';
import useCanManageMeta from '../hooks/useCanManageMeta';
import useConnectController from '../hooks/useConnectController';
import useMetaStatus from '../hooks/useMetaStatus';
import useQueues from '../hooks/useQueues';
import { resolveMetaProblem } from '../lib/errors';
import { groupAssetsByPage, type MetaPageGroup } from '../lib/status';
import type { MetaAssetView } from '../types';

const plural = (count: number, singular: string, pluralForm: string) => `${count} ${count === 1 ? singular : pluralForm}`;

export const ReadOnlyNotice = ({ children }: { children?: ReactNode }) => (
  <p className="flex items-center gap-2 rounded-md bg-surface-sunken px-3 py-2 text-sm text-muted-foreground">
    <Eye aria-hidden="true" className="size-4 shrink-0" />
    {children ?? 'Você está vendo em modo leitura. Só administradores conectam e alteram contas.'}
  </p>
);

/** Aba "Facebook e Instagram" do hub de Canais (/channels/meta). */
const MetaChannelsPage = () => {
  const canManage = useCanManageMeta();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const meta = useMetaStatus();
  const { status } = meta;
  const queues = useQueues({ enabled: meta.hasData && status.configured });
  const { updateAsset, checkAsset, deleteAsset } = useAssetMutations();
  const connect = useConnectController({ assets: status.assets, resumeFromUrl: true, canManage, ready: meta.hasData });

  const [busyGroupId, setBusyGroupId] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<MetaPageGroup | null>(null);

  const groups = useMemo(() => groupAssetsByPage(status.assets), [status.assets]);
  const attention = groups.filter((group) => group.status !== 'ACTIVE').length;
  const focusAssetId = searchParams.get('focus');

  const runCheck = useCallback(
    async (group: MetaPageGroup) => {
      setBusyGroupId(group.pageId);
      try {
        for (const asset of group.assets) {
          await checkAsset.mutateAsync(asset.id).catch(() => null);
        }
      } finally {
        setBusyGroupId(null);
      }
    },
    [checkAsset],
  );

  const handleAction = useCallback(
    (action: AssetGroupAction, group: MetaPageGroup) => {
      if (action === 'reconnect') connect.start('messaging', (group.page ?? group.instagram)?.id ?? null);
      else if (action === 'check') void runCheck(group);
      else setDisconnecting(group);
    },
    [connect, runCheck],
  );

  const handleDisconnect = useCallback(
    async (group: MetaPageGroup) => {
      // Instagram primeiro: ele depende do token da Página.
      const ordered = [...group.assets].sort((a, b) => (a.kind === 'INSTAGRAM_ACCOUNT' ? -1 : b.kind === 'INSTAGRAM_ACCOUNT' ? 1 : 0));
      try {
        for (const asset of ordered) await deleteAsset.mutateAsync(asset.id);
        toast.success(`${group.name} foi desconectada.`, { description: 'As conversas continuam na Inbox.' });
      } catch (error) {
        const problem = resolveMetaProblem(error, 'Não foi possível desconectar');
        toast.error(problem.title, { description: problem.action });
        throw error;
      }
    },
    [deleteAsset],
  );

  const handleQueueChange = useCallback(
    (asset: MetaAssetView, queueId: string | null) => {
      updateAsset.mutate(
        { assetId: asset.id, input: { queueId } },
        { onSuccess: () => toast.success('Fila atualizada. Vale para as próximas conversas.') },
      );
    },
    [updateAsset],
  );

  const headerMeta =
    groups.length > 0 ? (
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={cn('size-2 rounded-full', groups.length - attention > 0 ? 'bg-success' : 'bg-subtle-foreground')} />
          {plural(groups.length, 'Página conectada', 'Páginas conectadas')}
        </span>
        {attention > 0 ? (
          <>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5 text-warning-soft-foreground">
              <AlertTriangle aria-hidden="true" className="size-3.5" />
              {attention === 1 ? '1 precisa de atenção' : `${attention} precisam de atenção`}
            </span>
          </>
        ) : null}
      </span>
    ) : null;

  const actions =
    meta.hasData && status.configured && groups.length > 0 ? (
      <>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label="Atualizar lista" onClick={() => void meta.refresh()} disabled={meta.isFetching}>
              <RefreshCw aria-hidden="true" className={cn(meta.isFetching && 'animate-spin')} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Atualizar lista</TooltipContent>
        </Tooltip>
        {canManage ? (
          <Button type="button" onClick={() => connect.start('messaging')}>
            <Plus aria-hidden="true" />
            Conectar Página
          </Button>
        ) : null}
      </>
    ) : null;

  let content: ReactNode;
  if (meta.isLoading) {
    content = <MetaListSkeleton />;
  } else if (meta.error && !meta.hasData) {
    const problem = resolveMetaProblem(meta.error, 'Não foi possível carregar as contas da Meta');
    content = (
      <div className="rounded-xl border border-border bg-surface shadow-xs">
        <ErrorState title={problem.title} description={problem.action} error={meta.error} onRetry={() => void meta.refresh()} />
      </div>
    );
  } else if (!status.configured) {
    content = <MetaNotConfigured />;
  } else if (groups.length === 0) {
    content = <MetaEmptyState canManage={canManage} onConnect={() => connect.start('messaging')} />;
  } else {
    content = (
      <div className="space-y-3">
        {!canManage ? <ReadOnlyNotice /> : null}
        <MetaAssetsList
          groups={groups}
          canManage={canManage}
          queues={queues.data}
          queuesLoading={queues.isLoading}
          busyGroupId={busyGroupId}
          focusAssetId={focusAssetId}
          onAction={handleAction}
          onQueueChange={handleQueueChange}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Facebook e Instagram"
        description="Atenda o Messenger e o Instagram Direct na mesma Inbox do WhatsApp."
        meta={headerMeta}
        actions={actions}
      />
      {content}
      {canManage ? (
        <ConnectMetaSheet
          open={connect.open}
          onOpenChange={connect.setOpen}
          flow={connect.flow}
          assets={status.assets}
          queues={queues.data}
          queuesLoading={queues.isLoading}
          onRecheck={(assetId) => checkAsset.mutateAsync(assetId)}
          onDone={(purpose) => {
            void meta.refresh();
            if (purpose === 'leads') navigate('/channels/lead-ads');
          }}
        />
      ) : null}
      <DisconnectPageDialog
        group={disconnecting}
        onOpenChange={(value) => {
          if (!value) setDisconnecting(null);
        }}
        onConfirm={handleDisconnect}
      />
    </div>
  );
};

export default MetaChannelsPage;

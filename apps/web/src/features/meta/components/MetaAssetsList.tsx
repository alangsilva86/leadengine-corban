import { useEffect, useRef, useState } from 'react';
import { Activity, Loader2, MoreHorizontal, RefreshCw, Unplug } from 'lucide-react';

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui-kit';
import { Button } from '@/components/ui/button.jsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui-kit';
import { formatRelativeLong } from '@/lib/relative-time';
import { cn } from '@/lib/utils.js';

import AssetAvatar from './AssetAvatar';
import AssetStatusBadge from './AssetStatusBadge';
import ChannelChips from './ChannelChips';
import { IssueCallout } from './IssueCallout';
import QueueSelect from './QueueSelect';
import { InstagramIcon, MessengerIcon } from './brand-icons';
import type { QueueOption } from '../hooks/useQueues';
import { issueToProblem } from '../lib/errors';
import type { MetaPageGroup } from '../lib/status';
import type { MetaAssetView } from '../types';

export type AssetGroupAction = 'reconnect' | 'check' | 'disconnect';

type MetaAssetsListProps = {
  groups: MetaPageGroup[];
  canManage: boolean;
  queues: QueueOption[] | undefined;
  queuesLoading: boolean;
  busyGroupId: string | null;
  focusAssetId?: string | null;
  onAction: (action: AssetGroupAction, group: MetaPageGroup) => void;
  onQueueChange: (asset: MetaAssetView, queueId: string | null) => void;
};

const lastMessageLabel = (assets: MetaAssetView[]) => {
  const latest = assets
    .map((asset) => asset.lastEventAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const relative = latest ? formatRelativeLong(latest) : null;
  return relative ? `Última mensagem ${relative}` : 'Nenhuma mensagem ainda';
};

/** Contas da Meta agrupadas por Página (o Instagram aparece dentro da Página a que está vinculado). */
export const MetaAssetsList = ({
  groups,
  canManage,
  queues,
  queuesLoading,
  busyGroupId,
  focusAssetId = null,
  onAction,
  onQueueChange,
}: MetaAssetsListProps) => (
  <ul aria-label="Páginas conectadas" className="space-y-3">
    {groups.map((group) => (
      <PageCard
        key={group.pageId}
        group={group}
        canManage={canManage}
        queues={queues}
        queuesLoading={queuesLoading}
        busy={busyGroupId === group.pageId}
        focused={Boolean(focusAssetId && group.assets.some((asset) => asset.id === focusAssetId))}
        onAction={onAction}
        onQueueChange={onQueueChange}
      />
    ))}
  </ul>
);

type PageCardProps = Omit<MetaAssetsListProps, 'groups' | 'busyGroupId' | 'focusAssetId'> & {
  group: MetaPageGroup;
  busy: boolean;
  focused: boolean;
};

const PageCard = ({ group, canManage, queues, queuesLoading, busy, focused, onAction, onQueueChange }: PageCardProps) => {
  const ref = useRef<HTMLLIElement | null>(null);
  const titleId = `meta-page-${group.pageId}`;

  // Veio do "Resolver" da faixa de atenção: rola até o cartão e destaca.
  useEffect(() => {
    if (!focused) return;
    ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    ref.current?.focus({ preventScroll: true });
  }, [focused]);

  const channelAssets = [group.page, group.instagram].filter((asset): asset is MetaAssetView => Boolean(asset));

  return (
    <li
      ref={ref}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-status={group.status}
      className={cn(
        'rounded-xl border border-border bg-surface shadow-xs outline-none transition-shadow',
        focused && 'ring-2 ring-warning',
        busy && 'opacity-70',
      )}
    >
      <div className="flex items-start gap-3 p-4 sm:p-5">
        <AssetAvatar name={group.name} pictureUrl={group.pictureUrl} brand={group.page ? 'facebook' : 'instagram'} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 id={titleId} className="truncate font-semibold text-foreground">
              {group.name}
            </h3>
            {group.instagram?.username ? (
              <span className="truncate text-sm text-muted-foreground">@{group.instagram.username}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <AssetStatusBadge status={group.status} />
            <ChannelChips
              messenger={Boolean(group.page?.messagingEnabled)}
              instagram={Boolean(group.instagram)}
              leads={Boolean(group.page?.leadsEnabled)}
            />
          </div>
          <p className="text-xs text-muted-foreground">{lastMessageLabel(group.assets)}</p>
        </div>
        {canManage ? <GroupActionsMenu group={group} busy={busy} onAction={onAction} /> : null}
      </div>

      <ul aria-label={`Canais de ${group.name}`} className="divide-y divide-border border-t border-border">
        {channelAssets.map((asset) => (
          <AssetRow
            key={asset.id}
            asset={asset}
            canManage={canManage}
            queues={queues}
            queuesLoading={queuesLoading}
            busy={busy}
            onReconnect={() => onAction('reconnect', group)}
            onCheck={() => onAction('check', group)}
            onQueueChange={onQueueChange}
          />
        ))}
      </ul>
    </li>
  );
};

type AssetRowProps = {
  asset: MetaAssetView;
  canManage: boolean;
  queues: QueueOption[] | undefined;
  queuesLoading: boolean;
  busy: boolean;
  onReconnect: () => void;
  onCheck: () => void;
  onQueueChange: (asset: MetaAssetView, queueId: string | null) => void;
};

const AssetRow = ({ asset, canManage, queues, queuesLoading, busy, onReconnect, onCheck, onQueueChange }: AssetRowProps) => {
  const isInstagram = asset.kind === 'INSTAGRAM_ACCOUNT';
  const channelLabel = isInstagram ? 'Instagram Direct' : 'Messenger';
  const handle = isInstagram ? (asset.username ? `@${asset.username}` : asset.name) : asset.name;
  const disconnected = asset.status === 'DISCONNECTED';
  const showQueue = isInstagram || asset.messagingEnabled;

  return (
    <li className="space-y-3 px-4 py-3 sm:px-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {isInstagram ? <InstagramIcon colored className="size-5 shrink-0" /> : <MessengerIcon colored className="size-5 shrink-0" />}
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">{channelLabel}</p>
            <p className="truncate text-xs text-muted-foreground">{handle}</p>
          </div>
          {asset.status !== 'ACTIVE' ? <AssetStatusBadge status={asset.status} className="ml-1" /> : null}
        </div>
        {showQueue ? (
          <QueueSelect
            className="sm:w-56"
            label={`Fila do ${channelLabel} de ${asset.name}`}
            hideLabel
            value={asset.queueId}
            onChange={(queueId) => onQueueChange(asset, queueId)}
            queues={queues}
            loading={queuesLoading}
            disabled={!canManage || busy}
          />
        ) : (
          <span className="text-xs text-muted-foreground">Mensagens desligadas</span>
        )}
      </div>
      {asset.issue ? (
        <IssueCallout
          live="none"
          tone={disconnected ? 'danger' : 'warning'}
          problem={issueToProblem(asset.issue)}
          helpLabel="Ver como resolver"
          actions={
            canManage ? (
              disconnected ? (
                <Button type="button" size="sm" onClick={onReconnect} disabled={busy}>
                  <RefreshCw aria-hidden="true" />
                  Reconectar
                </Button>
              ) : (
                <Button type="button" size="sm" variant="outline" onClick={onCheck} disabled={busy}>
                  {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : <Activity aria-hidden="true" />}
                  Já ajustei, verificar agora
                </Button>
              )
            ) : null
          }
        />
      ) : null}
    </li>
  );
};

const GroupActionsMenu = ({
  group,
  busy,
  onAction,
}: {
  group: MetaPageGroup;
  busy: boolean;
  onAction: (action: AssetGroupAction, group: MetaPageGroup) => void;
}) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Mais ações para ${group.name}`} disabled={busy}>
        {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : <MoreHorizontal aria-hidden="true" />}
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-52">
      <DropdownMenuItem onSelect={() => onAction('reconnect', group)}>
        <RefreshCw aria-hidden="true" />
        Reconectar
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onAction('check', group)}>
        <Activity aria-hidden="true" />
        Verificar agora
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" onSelect={() => onAction('disconnect', group)}>
        <Unplug aria-hidden="true" />
        Desconectar
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
);

type DisconnectDialogProps = {
  group: MetaPageGroup | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (group: MetaPageGroup) => Promise<void>;
};

/** Confirmação com as consequências concretas — e a garantia de que as conversas ficam. */
export const DisconnectPageDialog = ({ group, onOpenChange, onConfirm }: DisconnectDialogProps) => {
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    if (!group) setSubmitting(false);
  }, [group]);
  if (!group) return null;

  const channels = [group.page?.messagingEnabled ? 'do Messenger' : null, group.instagram ? 'do Instagram' : null].filter(Boolean);
  const consequences = [
    channels.length > 0
      ? `Novas mensagens ${channels.join(' e ')} deixam de chegar na Inbox.`
      : 'O LeadEngine deixa de receber eventos desta Página.',
    group.page?.leadsEnabled ? 'Leads dos formulários de anúncio desta Página deixam de chegar.' : null,
    'As conversas, os contatos e os leads que já estão no LeadEngine continuam aqui.',
    'Para voltar, é só conectar de novo.',
  ].filter((line): line is string => Boolean(line));

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      await onConfirm(group);
      onOpenChange(false);
    } catch {
      setSubmitting(false);
    }
  };

  return (
    <AlertDialog open onOpenChange={(value: boolean) => (!submitting ? onOpenChange(value) : undefined)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Desconectar {group.name}?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-sm text-muted-foreground">
              <p>Ao desconectar:</p>
              <ul className="list-disc space-y-1.5 pl-5">
                {consequences.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={submitting}>Cancelar</AlertDialogCancel>
          <Button type="button" variant="destructive" onClick={handleConfirm} disabled={submitting}>
            {submitting ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Desconectar
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export default MetaAssetsList;

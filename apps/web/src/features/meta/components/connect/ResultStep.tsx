import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, ExternalLink, Loader2, MessageSquare, RotateCw } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';

import AssetAvatar from '../AssetAvatar';
import AssetStatusBadge from '../AssetStatusBadge';
import ChannelChips from '../ChannelChips';
import { IssueCallout } from '../IssueCallout';
import { InstagramIcon, MessengerIcon } from '../brand-icons';
import useListenForMessage from '../../hooks/useListenForMessage';
import { issueToProblem } from '../../lib/errors';
import type { ConnectAssetsResult, MetaAssetView, MetaAuthorizationAssets, MetaLoginPurpose } from '../../types';
import StepLayout from './StepLayout';

type PageResult = {
  pageId: string;
  name: string;
  pictureUrl: string | null;
  ok: boolean;
  assets: MetaAssetView[];
  issues: Array<{ key: string; issue: NonNullable<MetaAssetView['issue']> }>;
};

export const buildPageResults = (
  result: ConnectAssetsResult,
  authorization: MetaAuthorizationAssets | null,
  rechecked: Record<string, MetaAssetView> = {},
): PageResult[] =>
  result.results.map((item) => {
    const assets = result.assets
      .filter((asset) => asset.pageId === item.pageId)
      .map((asset) => rechecked[asset.id] ?? asset);
    const page = authorization?.pages.find((candidate) => candidate.pageId === item.pageId);
    const issues: PageResult['issues'] = [];
    // Depois de "conferir de novo", vale o status atual dos ativos, não o problema do momento da conexão.
    const recheckedAll = assets.length > 0 && assets.every((asset) => rechecked[asset.id]);
    if (item.issue && !recheckedAll) issues.push({ key: `page-${item.pageId}`, issue: item.issue });
    for (const asset of assets) {
      if (asset.issue && asset.issue.code !== item.issue?.code) issues.push({ key: asset.id, issue: asset.issue });
    }
    const head = assets.find((asset) => asset.kind === 'FACEBOOK_PAGE') ?? assets[0];
    return {
      pageId: item.pageId,
      name: page?.name ?? head?.name ?? 'Página',
      pictureUrl: page?.pictureUrl ?? head?.pictureUrl ?? null,
      ok: item.ok && issues.length === 0,
      assets,
      issues,
    };
  });

type ResultStepProps = {
  purpose: MetaLoginPurpose;
  result: ConnectAssetsResult;
  authorization: MetaAuthorizationAssets | null;
  showStepNumber: boolean;
  /** "Já ajustei, conferir de novo": roda a verificação de saúde do ativo. */
  onRecheck: (assetId: string) => Promise<MetaAssetView | null>;
  onDone: () => void;
};

/** Passo 4: o que conectou, o que precisa de ajuste e o teste ao vivo ("Mande uma mensagem agora"). */
export const ResultStep = ({ purpose, result, authorization, showStepNumber, onRecheck, onDone }: ResultStepProps) => {
  const [rechecked, setRechecked] = useState<Record<string, MetaAssetView>>({});
  const [checkingPageId, setCheckingPageId] = useState<string | null>(null);
  const pages = useMemo(() => buildPageResults(result, authorization, rechecked), [result, authorization, rechecked]);

  const recheckPage = async (page: PageResult) => {
    setCheckingPageId(page.pageId);
    try {
      const updated = await Promise.all(page.assets.map((asset) => onRecheck(asset.id).catch(() => null)));
      setRechecked((current) => {
        const next = { ...current };
        for (const asset of updated) if (asset?.id) next[asset.id] = asset;
        return next;
      });
    } finally {
      setCheckingPageId(null);
    }
  };
  const okCount = pages.filter((page) => page.ok).length;
  const issueCount = pages.length - okCount;
  const isLeads = purpose === 'leads';

  // Escuta os ativos de mensagens que ficaram ativos (no máximo 4 para não pesar).
  const listenable = useMemo(
    () => result.assets.filter((asset) => asset.status === 'ACTIVE' && asset.messagingEnabled).slice(0, 4),
    [result.assets],
  );
  const listen = useListenForMessage({ assetIds: listenable.map((asset) => asset.id), enabled: !isLeads && listenable.length > 0 });
  const receivedAsset = listenable.find((asset) => asset.id === listen.receivedAssetId) ?? null;
  const firstPage = listenable.find((asset) => asset.kind === 'FACEBOOK_PAGE') ?? null;
  const firstInstagram = listenable.find((asset) => asset.kind === 'INSTAGRAM_ACCOUNT' && asset.username) ?? null;

  const title = isLeads
    ? issueCount === 0
      ? 'Leads liberados'
      : 'Quase lá: falta um ajuste'
    : issueCount === 0
      ? okCount === 1
        ? 'Página conectada'
        : `${okCount} Páginas conectadas`
      : okCount === 0
        ? 'Falta um ajuste para funcionar'
        : `${okCount} conectada${okCount === 1 ? '' : 's'}, ${issueCount} precisa${issueCount === 1 ? '' : 'm'} de ajuste`;

  return (
    <StepLayout
      stepKey="result"
      stepNumber={showStepNumber ? 4 : null}
      title={title}
      description={
        isLeads
          ? 'Agora escolha quais formulários ligar e para onde vai cada resposta.'
          : 'Conferimos cada conta. Veja o resultado e faça o teste.'
      }
      footer={
        isLeads ? (
          <Button type="button" onClick={onDone}>
            Configurar formulários
          </Button>
        ) : (
          <Button type="button" onClick={onDone} variant={listen.phase === 'received' ? 'default' : 'outline'}>
            Concluir
          </Button>
        )
      }
    >
      <ul aria-label="Resultado por Página" className="space-y-3">
        {pages.map((page) => (
          <li key={page.pageId} className="space-y-3 rounded-lg border border-border p-4">
            <div className="flex items-start gap-3">
              <AssetAvatar name={page.name} pictureUrl={page.pictureUrl} brand="facebook" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate font-medium text-foreground">{page.name}</p>
                  <AssetStatusBadge status={page.ok ? 'ACTIVE' : 'NEEDS_ATTENTION'} />
                </div>
                <ChannelChips
                  messenger={page.assets.some((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.messagingEnabled)}
                  instagram={page.assets.some((asset) => asset.kind === 'INSTAGRAM_ACCOUNT')}
                  leads={page.assets.some((asset) => asset.leadsEnabled)}
                />
              </div>
            </div>
            {page.issues.map(({ key, issue }) => (
              <IssueCallout
                key={key}
                live="none"
                problem={issueToProblem(issue)}
                helpLabel="Ver como resolver"
                actions={
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void recheckPage(page)}
                    disabled={checkingPageId === page.pageId || page.assets.length === 0}
                  >
                    {checkingPageId === page.pageId ? (
                      <Loader2 aria-hidden="true" className="animate-spin" />
                    ) : (
                      <RotateCw aria-hidden="true" />
                    )}
                    Já ajustei, conferir de novo
                  </Button>
                }
              />
            ))}
          </li>
        ))}
      </ul>

      {!isLeads && listenable.length > 0 && listen.phase !== 'skipped' ? (
        <section aria-labelledby="meta-live-test-title" className="space-y-3 rounded-lg border border-border bg-surface-sunken p-4">
          <h3 id="meta-live-test-title" className="text-sm font-semibold text-foreground">
            Teste agora
          </h3>
          <div role="status" aria-live="polite" className="space-y-3">
            {listen.phase === 'received' ? (
              <div className="flex items-start gap-3">
                <CheckCircle2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-success" />
                <div className="space-y-1">
                  <p className="font-medium text-foreground">Recebemos! ✓</p>
                  <p className="text-sm text-muted-foreground">
                    A mensagem{receivedAsset ? ` para ${receivedAsset.username ? `@${receivedAsset.username}` : receivedAsset.name}` : ''} já
                    está na Inbox do seu time.
                  </p>
                  <Button asChild size="sm" className="mt-1">
                    <Link to="/inbox">
                      <MessageSquare aria-hidden="true" />
                      Abrir Inbox
                    </Link>
                  </Button>
                </div>
              </div>
            ) : listen.phase === 'timeout' ? (
              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground">Ainda não chegou nenhuma mensagem.</p>
                <p className="text-sm text-muted-foreground">
                  Confira se mandou para a Página certa e de outro perfil (mensagens da própria Página não contam).
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={listen.restart}>
                    Escutar de novo
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={listen.skip}>
                    Pular
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="flex items-center gap-2 text-sm text-foreground">
                  <span aria-hidden="true" className="relative flex size-2">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-info opacity-60 motion-reduce:hidden" />
                    <span className="relative inline-flex size-2 rounded-full bg-info" />
                  </span>
                  Mande uma mensagem para a Página agora, de outro perfil. Estamos escutando…
                </p>
                <div className="flex flex-wrap gap-2">
                  {firstPage ? (
                    <Button asChild size="sm" variant="outline">
                      <a href={`https://m.me/${encodeURIComponent(firstPage.externalId || firstPage.pageId)}`} target="_blank" rel="noreferrer noopener">
                        <MessengerIcon colored className="size-4" />
                        Abrir no Messenger
                        <ExternalLink aria-hidden="true" />
                        <span className="sr-only">(abre em nova aba)</span>
                      </a>
                    </Button>
                  ) : null}
                  {firstInstagram?.username ? (
                    <Button asChild size="sm" variant="outline">
                      <a href={`https://ig.me/m/${encodeURIComponent(firstInstagram.username)}`} target="_blank" rel="noreferrer noopener">
                        <InstagramIcon colored className="size-4" />
                        Abrir no Instagram
                        <ExternalLink aria-hidden="true" />
                        <span className="sr-only">(abre em nova aba)</span>
                      </a>
                    </Button>
                  ) : null}
                  <Button type="button" size="sm" variant="ghost" onClick={listen.skip}>
                    Pular
                  </Button>
                </div>
              </div>
            )}
          </div>
        </section>
      ) : null}
    </StepLayout>
  );
};

export default ResultStep;

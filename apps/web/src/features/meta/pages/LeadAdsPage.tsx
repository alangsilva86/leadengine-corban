import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ClipboardList, KeyRound, Plus, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import { ErrorState, PageHeader } from '@/components/page';
import { Button } from '@/components/ui/button.jsx';

import AssetAvatar from '../components/AssetAvatar';
import AssetStatusBadge from '../components/AssetStatusBadge';
import { IssueCallout } from '../components/IssueCallout';
import MetaLoginButton from '../components/MetaLoginButton';
import { MetaListSkeleton, MetaNotConfigured } from '../components/MetaStates';
import ConnectMetaSheet from '../components/connect/ConnectMetaSheet';
import LeadFormSheet from '../components/leads/LeadFormSheet';
import LeadFormsTable, { LeadFormsSkeleton } from '../components/leads/LeadFormsTable';
import useAssetMutations from '../hooks/useAssetMutations';
import useCanManageMeta from '../hooks/useCanManageMeta';
import useConnectController from '../hooks/useConnectController';
import { useLeadForms, useUpdateLeadForm } from '../hooks/useLeadForms';
import useMetaStatus from '../hooks/useMetaStatus';
import useQueues from '../hooks/useQueues';
import { issueToProblem, resolveMetaProblem } from '../lib/errors';
import { validateMapping } from '../lib/mapping';
import { hasLeadsScope } from '../lib/status';
import type { MetaAssetView, MetaLeadFormView } from '../types';
import { ReadOnlyNotice } from './MetaChannelsPage';

/** Aba "Formulários de anúncio" do hub de Canais (/channels/lead-ads). */
const LeadAdsPage = () => {
  const canManage = useCanManageMeta();
  const meta = useMetaStatus();
  const { status } = meta;
  const queues = useQueues({ enabled: canManage && meta.hasData });
  const { checkAsset } = useAssetMutations();
  const connect = useConnectController({ assets: status.assets, canManage, ready: meta.hasData });

  const pages = useMemo(() => status.assets.filter((asset) => asset.kind === 'FACEBOOK_PAGE'), [status.assets]);

  let content: ReactNode;
  if (meta.isLoading) {
    content = <MetaListSkeleton label="Carregando Páginas" />;
  } else if (meta.error && !meta.hasData) {
    const problem = resolveMetaProblem(meta.error, 'Não foi possível carregar os formulários');
    content = (
      <div className="rounded-xl border border-border bg-surface shadow-xs">
        <ErrorState title={problem.title} description={problem.action} error={meta.error} onRetry={() => void meta.refresh()} />
      </div>
    );
  } else if (!status.configured) {
    content = <MetaNotConfigured />;
  } else if (pages.length === 0) {
    content = (
      <section aria-labelledby="lead-ads-empty-title" className="rounded-xl border border-border bg-surface px-6 py-12 text-center shadow-xs">
        <div className="mx-auto flex max-w-lg flex-col items-center gap-4">
          <div className="flex size-14 items-center justify-center rounded-2xl bg-primary-soft text-primary-soft-foreground">
            <ClipboardList aria-hidden="true" className="size-7" />
          </div>
          <div className="space-y-2">
            <h2 id="lead-ads-empty-title" className="text-lg font-semibold text-foreground">
              Conecte uma Página primeiro
            </h2>
            <p className="text-sm text-muted-foreground">
              Os formulários de anúncio do Facebook e do Instagram pertencem a uma Página. Conecte a Página e depois libere os
              leads aqui.
            </p>
          </div>
          {canManage ? (
            <Button asChild>
              <Link to="/channels/meta?connect=1">
                <Plus aria-hidden="true" />
                Conectar Página
              </Link>
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">Peça a um administrador da sua empresa para conectar.</p>
          )}
        </div>
      </section>
    );
  } else {
    content = (
      <div className="space-y-4">
        {!canManage ? <ReadOnlyNotice>Você está vendo em modo leitura. Só administradores ligam e configuram formulários.</ReadOnlyNotice> : null}
        {pages.map((page) => (
          <LeadAdsPageSection
            key={page.id}
            page={page}
            canManage={canManage}
            leadsLoginAvailable={status.leadsLoginAvailable}
            onAuthorize={() => connect.start('leads', page.id)}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Formulários de anúncio"
        description="Leads dos formulários do Facebook e do Instagram entram no LeadEngine na hora, com fila e dono."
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
          onDone={() => void meta.refresh()}
        />
      ) : null}
    </div>
  );
};

type SectionProps = {
  page: MetaAssetView;
  canManage: boolean;
  leadsLoginAvailable: boolean;
  onAuthorize: () => void;
};

const LeadAdsPageSection = ({ page, canManage, leadsLoginAvailable, onAuthorize }: SectionProps) => {
  const needsAuthorization = !page.leadsEnabled || !hasLeadsScope(page);
  const forms = useLeadForms(page.id, { enabled: !needsAuthorization });
  const update = useUpdateLeadForm(page.id);
  const [selected, setSelected] = useState<{ id: string; intent: 'configure' | 'enable' } | null>(null);
  const [pendingFormId, setPendingFormId] = useState<string | null>(null);
  const titleId = `lead-ads-${page.id}`;
  const selectedForm = selected ? forms.forms.find((form) => form.id === selected.id) ?? null : null;
  const leadsIssue = page.issue?.code === 'LEADS_ACCESS_BLOCKED' ? page.issue : null;
  const firstForm = forms.forms[0];

  const handleToggle = useCallback(
    (form: MetaLeadFormView, enabled: boolean) => {
      // Ligar sem Nome/Telefone mapeados: abre a configuração mostrando o que falta.
      if (enabled && !validateMapping(form.fieldMapping ?? {}, form.questions).canEnable) {
        setSelected({ id: form.id, intent: 'enable' });
        return;
      }
      setPendingFormId(form.id);
      update.mutate(
        { formId: form.id, input: { enabled } },
        {
          onSuccess: () => toast.success(enabled ? `${form.name} ligado. Os próximos leads entram no LeadEngine.` : `${form.name} desligado.`),
          onError: (error) => {
            const problem = resolveMetaProblem(error, enabled ? 'Não foi possível ligar o formulário' : 'Não foi possível desligar o formulário');
            toast.error(problem.title, { description: problem.action });
          },
          onSettled: () => setPendingFormId(null),
        },
      );
    },
    [update],
  );

  let body: ReactNode;
  if (needsAuthorization) {
    body = (
      <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center">
        <div className="flex flex-1 items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary-soft-foreground">
            <KeyRound aria-hidden="true" className="size-4" />
          </span>
          <div className="space-y-1">
            <p className="font-medium text-foreground">Libere os leads desta Página</p>
            <p className="text-sm text-muted-foreground">
              {leadsLoginAvailable
                ? 'Autorize o LeadEngine a ler os leads dos formulários de anúncio. Leva um minuto e não altera seus anúncios.'
                : 'Quem administra a plataforma LeadEngine precisa ativar os formulários de anúncio nesta instalação.'}
            </p>
          </div>
        </div>
        {canManage && leadsLoginAvailable ? (
          <MetaLoginButton size="default" onClick={onAuthorize}>
            Liberar leads
          </MetaLoginButton>
        ) : null}
      </div>
    );
  } else if (forms.isLoading) {
    body = <LeadFormsSkeleton />;
  } else if (forms.isError) {
    const problem = resolveMetaProblem(forms.error, 'Não foi possível carregar os formulários');
    body = <ErrorState size="compact" title={problem.title} description={problem.action} error={forms.error} onRetry={() => void forms.refetch()} />;
  } else if (forms.forms.length === 0) {
    body = (
      <div className="space-y-3 px-5 py-8 text-center">
        <p className="font-medium text-foreground">Nenhum formulário nesta Página</p>
        <p className="text-sm text-muted-foreground">Criou um formulário agora há pouco? Busque de novo na Meta.</p>
        {canManage ? (
          <Button type="button" variant="outline" onClick={() => forms.refreshFromMeta.mutate()} disabled={forms.refreshFromMeta.isPending}>
            <RefreshCw aria-hidden="true" className={forms.refreshFromMeta.isPending ? 'animate-spin' : undefined} />
            Buscar formulários na Meta
          </Button>
        ) : null}
      </div>
    );
  } else {
    body = (
      <LeadFormsTable
        forms={forms.forms}
        canManage={canManage}
        pendingFormId={pendingFormId}
        onToggle={handleToggle}
        onConfigure={(form) => setSelected({ id: form.id, intent: 'configure' })}
      />
    );
  }

  return (
    <section aria-labelledby={titleId} className="overflow-hidden rounded-xl border border-border bg-surface shadow-xs">
      <header className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-4">
        <AssetAvatar name={page.name} pictureUrl={page.pictureUrl} brand="facebook" size="sm" />
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="truncate font-semibold text-foreground">
            {page.name}
          </h2>
        </div>
        {page.status !== 'ACTIVE' ? <AssetStatusBadge status={page.status} /> : null}
        {!needsAuthorization && canManage && forms.forms.length > 0 ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => forms.refreshFromMeta.mutate()} disabled={forms.refreshFromMeta.isPending}>
            <RefreshCw aria-hidden="true" className={forms.refreshFromMeta.isPending ? 'animate-spin' : undefined} />
            Buscar formulários novos
          </Button>
        ) : null}
      </header>
      {leadsIssue ? (
        <div className="border-b border-border p-4">
          <IssueCallout
            live="none"
            problem={issueToProblem(leadsIssue)}
            actions={
              canManage && selectedForm === null && firstForm ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => setSelected({ id: firstForm.id, intent: 'configure' })}>
                  Já liberei, testar com um lead
                </Button>
              ) : null
            }
          />
        </div>
      ) : null}
      {body}
      <LeadFormSheet
        form={selectedForm}
        assetId={page.id}
        canManage={canManage}
        intent={selected?.intent ?? 'configure'}
        onOpenChange={(value) => {
          if (!value) setSelected(null);
        }}
      />
    </section>
  );
};

export default LeadAdsPage;

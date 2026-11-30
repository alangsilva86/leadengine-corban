import { useEffect, useId, useMemo, useState } from 'react';
import { ArrowRight, ChevronDown, Loader2, RefreshCw, Search } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Checkbox } from '../ui-kit';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { TONE_SOFT_CLASSES } from '@/lib/tones';
import { cn } from '@/lib/utils.js';

import AssetAvatar from '../AssetAvatar';
import { IssueCallout } from '../IssueCallout';
import QueueSelect from '../QueueSelect';
import { InstagramIcon, MessengerIcon } from '../brand-icons';
import type { QueueOption } from '../../hooks/useQueues';
import {
  type AvailabilityCopy,
  defaultPageSelection,
  describeInstagramAvailability,
  describePageAvailability,
} from '../../lib/availability';
import type { ResolvedMetaProblem } from '../../lib/errors';
import { describeScope } from '../../lib/scopes';
import type {
  MetaAssetSelection,
  MetaAssetView,
  MetaAuthorizationAssets,
  MetaAuthorizationPage,
  MetaLoginPurpose,
} from '../../types';
import StepLayout from './StepLayout';

export const SEARCH_THRESHOLD = 8;

type PageChoice = { messenger: boolean; instagram: boolean; leads: boolean; queueId: string | null; queueTouched: boolean };

const AvailabilityBadge = ({ copy }: { copy: AvailabilityCopy }) => (
  <span className={cn('inline-flex w-fit items-center rounded-full px-2 py-0.5 text-xs font-medium', TONE_SOFT_CLASSES[copy.tone])}>
    {copy.label}
  </span>
);

type ChooseAccountsStepProps = {
  authorization: MetaAuthorizationAssets;
  purpose: MetaLoginPurpose;
  assets: MetaAssetView[];
  queues: QueueOption[] | undefined;
  queuesLoading: boolean;
  saving: boolean;
  problem: ResolvedMetaProblem | null;
  /** Reconexão/leads em que a Página-alvo não veio da Meta. */
  targetName: string | null;
  showStepNumber: boolean;
  onSubmit: (selections: MetaAssetSelection[]) => void;
  onReviewAccess: () => void;
  onCancel: () => void;
};

/** Passo 3: escolher Páginas e Instagram, com a disponibilidade real de cada um. */
export const ChooseAccountsStep = ({
  authorization,
  purpose,
  assets,
  queues,
  queuesLoading,
  saving,
  problem,
  targetName,
  showStepNumber,
  onSubmit,
  onReviewAccess,
  onCancel,
}: ChooseAccountsStepProps) => {
  const searchId = useId();
  const isLeads = purpose === 'leads';
  const [query, setQuery] = useState('');
  const [choices, setChoices] = useState<Record<string, PageChoice>>({});

  useEffect(() => {
    const next: Record<string, PageChoice> = {};
    for (const page of authorization.pages) {
      const defaults = defaultPageSelection(page);
      const existing = assets.find((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.pageId === page.pageId);
      next[page.pageId] = { ...defaults, queueId: existing?.queueId ?? null, queueTouched: false };
    }
    setChoices(next);
  }, [authorization.authorizationId]);

  const pages = authorization.pages;
  const visiblePages = useMemo(() => {
    const term = query.trim().toLocaleLowerCase('pt-BR');
    if (!term) return pages;
    return pages.filter(
      (page) =>
        page.name.toLocaleLowerCase('pt-BR').includes(term) ||
        (page.instagram?.username ?? '').toLocaleLowerCase('pt-BR').includes(term.replace(/^@/, '')),
    );
  }, [pages, query]);

  const update = (pageId: string, patch: Partial<PageChoice>) =>
    setChoices((current) => {
      const base: PageChoice = current[pageId] ?? { messenger: false, instagram: false, leads: false, queueId: null, queueTouched: false };
      return { ...current, [pageId]: { ...base, ...patch } };
    });

  const isChecked = (choice: PageChoice | undefined) =>
    Boolean(choice && (isLeads ? choice.leads : choice.messenger || choice.instagram));

  const selections: MetaAssetSelection[] = pages
    .filter((page) => describePageAvailability(page).selectable && isChecked(choices[page.pageId]))
    .map((page) => {
      const choice = choices[page.pageId] as PageChoice;
      const pageAsset = assets.find((asset) => asset.kind === 'FACEBOOK_PAGE' && asset.pageId === page.pageId);
      const igAsset = assets.find((asset) => asset.kind === 'INSTAGRAM_ACCOUNT' && asset.pageId === page.pageId);
      const selection: MetaAssetSelection = isLeads
        ? {
            pageId: page.pageId,
            messenger: Boolean(pageAsset?.messagingEnabled),
            instagram: Boolean(igAsset),
            leads: true,
          }
        : {
            pageId: page.pageId,
            messenger: choice.messenger,
            instagram: choice.instagram,
            // Reconectar mensagens não desliga Lead Ads que já estava ligado.
            leads: Boolean(pageAsset?.leadsEnabled),
          };
      if (choice.queueTouched || !pageAsset) selection.queueId = choice.queueId;
      return selection;
    });

  const count = selections.length;
  const submitLabel = isLeads
    ? count === 1
      ? 'Liberar leads de 1 Página'
      : `Liberar leads de ${count} Páginas`
    : count === 1
      ? 'Conectar 1 Página'
      : `Conectar ${count} Páginas`;

  const missing = authorization.missingScopes;

  return (
    <StepLayout
      stepKey="choose"
      stepNumber={showStepNumber ? 3 : null}
      title={isLeads ? 'Escolha as Páginas dos formulários' : 'Escolha as contas'}
      description={
        isLeads
          ? 'Os leads dos formulários destas Páginas chegam no LeadEngine.'
          : 'Marque o que o seu time vai atender. Conferimos cada conta para você.'
      }
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
            Cancelar
          </Button>
          <Button type="button" onClick={() => onSubmit(selections)} disabled={saving || count === 0}>
            {saving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {saving ? 'Conectando…' : count === 0 ? 'Marque pelo menos uma conta' : submitLabel}
            {saving || count === 0 ? null : <ArrowRight aria-hidden="true" />}
          </Button>
        </>
      }
    >
      {problem ? <IssueCallout problem={problem} tone="danger" /> : null}

      {targetName ? (
        <IssueCallout
          live="none"
          problem={{
            title: `A Meta não liberou a Página ${targetName}`,
            action: 'Clique em Revisar acesso na Meta e marque esta Página na lista.',
            technical: null,
          }}
          actions={
            <Button type="button" size="sm" variant="outline" onClick={onReviewAccess}>
              <RefreshCw aria-hidden="true" />
              Revisar acesso na Meta
            </Button>
          }
        />
      ) : null}

      {missing.length > 0 ? (
        <IssueCallout
          live="none"
          problem={{
            title: 'A Meta não liberou tudo o que precisamos',
            action: 'Clique em Revisar acesso na Meta e mantenha todas as opções marcadas.',
            technical: `missingScopes: ${missing.join(', ')}`,
          }}
          actions={
            <Button type="button" size="sm" variant="outline" onClick={onReviewAccess}>
              <RefreshCw aria-hidden="true" />
              Revisar acesso na Meta
            </Button>
          }
        >
          <ul className="list-disc space-y-0.5 pl-4 text-foreground/80">
            {missing.map((scope) => (
              <li key={scope}>{describeScope(scope)}</li>
            ))}
          </ul>
        </IssueCallout>
      ) : null}

      {pages.length === 0 ? (
        <div className="space-y-3 rounded-lg border border-dashed border-border p-5 text-center">
          <p className="font-medium text-foreground">Nenhuma Página veio da Meta</p>
          <p className="text-sm text-muted-foreground">
            Isso acontece quando nenhuma Página é marcada na janela da Meta ou quando sua conta não administra nenhuma.
          </p>
          <Button type="button" variant="outline" onClick={onReviewAccess}>
            <RefreshCw aria-hidden="true" />
            Revisar acesso na Meta
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          {pages.length > SEARCH_THRESHOLD ? (
            <div className="relative">
              <Label htmlFor={searchId} className="sr-only">
                Buscar Página
              </Label>
              <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id={searchId}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Buscar Página ou @Instagram"
                className="pl-8"
              />
            </div>
          ) : null}

          <ul aria-label="Páginas autorizadas" className="space-y-3">
            {visiblePages.map((page) => (
              <PageRow
                key={page.pageId}
                page={page}
                choice={choices[page.pageId]}
                isLeads={isLeads}
                queues={queues}
                queuesLoading={queuesLoading}
                disabled={saving}
                onChange={(patch) => update(page.pageId, patch)}
              />
            ))}
          </ul>
          {visiblePages.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">Nenhuma Página com esse nome.</p>
          ) : null}
        </div>
      )}

      <details className="group rounded-lg border border-border">
        <summary className="flex cursor-pointer select-none items-center justify-between gap-2 px-4 py-3 text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Não encontrou sua Página?
          <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground transition-transform group-open:rotate-180" />
        </summary>
        <div className="space-y-3 border-t border-border px-4 py-3 text-sm text-muted-foreground">
          <ul className="list-disc space-y-1.5 pl-4">
            <li>Ela não foi marcada na janela da Meta. Faça o login de novo e marque todas as Páginas.</li>
            <li>Sua conta do Facebook não administra a Página. Peça acesso a quem administra.</li>
            <li>A Página está num portfólio de negócios em que você não tem acesso total.</li>
          </ul>
          <Button type="button" size="sm" variant="outline" onClick={onReviewAccess} disabled={saving}>
            <RefreshCw aria-hidden="true" />
            Revisar acesso na Meta
          </Button>
        </div>
      </details>
    </StepLayout>
  );
};

type PageRowProps = {
  page: MetaAuthorizationPage;
  choice: PageChoice | undefined;
  isLeads: boolean;
  queues: QueueOption[] | undefined;
  queuesLoading: boolean;
  disabled: boolean;
  onChange: (patch: Partial<PageChoice>) => void;
};

const PageRow = ({ page, choice, isLeads, queues, queuesLoading, disabled, onChange }: PageRowProps) => {
  const baseId = useId();
  const pageCopy = describePageAvailability(page);
  const selectable = pageCopy.selectable;
  const ig = page.instagram;
  const igCopy = ig ? describeInstagramAvailability(ig.availability) : null;
  const checked = Boolean(choice && (isLeads ? choice.leads : choice.messenger || choice.instagram));

  return (
    <li
      data-availability={page.availability}
      className={cn(
        'space-y-3 rounded-lg border border-border p-4 transition-colors',
        checked && 'border-primary/50 bg-primary-soft/30',
        !selectable && 'bg-surface-sunken',
      )}
    >
      <div className="flex items-start gap-3">
        <AssetAvatar name={page.name} pictureUrl={page.pictureUrl} brand="facebook" className={cn(!selectable && 'opacity-60')} />
        <div className="min-w-0 flex-1 space-y-1">
          <p className={cn('truncate font-medium', selectable ? 'text-foreground' : 'text-muted-foreground')}>{page.name}</p>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <AvailabilityBadge copy={pageCopy} />
            {page.category ? <span className="text-xs text-muted-foreground">{page.category}</span> : null}
          </div>
          {pageCopy.explanation ? <p className="text-xs text-muted-foreground">{pageCopy.explanation}</p> : null}
        </div>
      </div>

      {selectable ? (
        <div className="space-y-2 pl-13">
          {isLeads ? (
            <div className="flex items-center gap-2.5">
              <Checkbox
                id={`${baseId}-leads`}
                checked={Boolean(choice?.leads)}
                onCheckedChange={(value: boolean | 'indeterminate') => onChange({ leads: value === true })}
                disabled={disabled}
              />
              <Label htmlFor={`${baseId}-leads`} className="font-normal">
                Receber leads dos formulários
              </Label>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2.5">
                <Checkbox
                  id={`${baseId}-messenger`}
                  checked={Boolean(choice?.messenger)}
                  onCheckedChange={(value: boolean | 'indeterminate') => onChange({ messenger: value === true })}
                  disabled={disabled}
                  aria-label={`Messenger de ${page.name}`}
                />
                <Label htmlFor={`${baseId}-messenger`} className="flex items-center gap-1.5 font-normal">
                  <MessengerIcon colored className="size-4" />
                  Messenger
                </Label>
              </div>
              {ig && igCopy ? (
                <div className="space-y-1">
                  <div className="flex items-center gap-2.5">
                    <Checkbox
                      id={`${baseId}-instagram`}
                      checked={Boolean(choice?.instagram)}
                      onCheckedChange={(value: boolean | 'indeterminate') => onChange({ instagram: value === true })}
                      disabled={disabled || !igCopy.selectable}
                      aria-label={`Instagram @${ig.username}`}
                    />
                    <Label
                      htmlFor={`${baseId}-instagram`}
                      className={cn('flex min-w-0 items-center gap-1.5 font-normal', !igCopy.selectable && 'text-muted-foreground')}
                    >
                      <InstagramIcon colored className="size-4" />
                      <span className="truncate">Instagram @{ig.username}</span>
                    </Label>
                    {ig.availability !== 'AVAILABLE' ? <AvailabilityBadge copy={igCopy} /> : null}
                  </div>
                  {igCopy.explanation ? <p className="pl-6.5 text-xs text-muted-foreground">{igCopy.explanation}</p> : null}
                </div>
              ) : (
                <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                  <InstagramIcon className="mt-0.5 size-3.5 shrink-0" />
                  Nenhum Instagram profissional vinculado a esta Página. Vincule no app do Instagram e revise o acesso para conectá-lo.
                </p>
              )}
              {checked ? (
                <QueueSelect
                  className="max-w-xs pt-1"
                  label="Fila das conversas"
                  value={choice?.queueId ?? null}
                  onChange={(queueId) => onChange({ queueId, queueTouched: true })}
                  queues={queues}
                  loading={queuesLoading}
                  disabled={disabled}
                />
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </li>
  );
};

export default ChooseAccountsStep;

import { useId, useMemo } from 'react';
import { AlertTriangle, Ban, Clock, Loader2, RefreshCw, RotateCw } from 'lucide-react';

import { Badge } from '@/components/ui/badge.jsx';
import { Button } from '@/components/ui/button.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { cn } from '@/lib/utils.js';

import {
  MARGIN_STALE_AFTER_DAYS,
  describeMargin,
  describeVinculoSuppression,
  isFatorcardBenefitMargin,
  formatCivilDate,
  formatDay,
  formatDayTime,
  resolveContactRestriction,
  resolveRefreshRequest,
  sortMargins,
} from '../lib/margins.js';

const HEADLINE_TONE = {
  success: 'text-foreground',
  neutral: 'text-muted-foreground',
  danger: 'text-danger-soft-foreground',
};

/** O que o atendente precisa saber sobre a execução do pedido: não é o LeadEngine que consulta o portal. */
export const REFRESH_HELP = 'Quem faz a leitura é a operação do Margens, no portal da averbadora. Não é imediato.';

const Detail = ({ label, children }) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-sm text-foreground [overflow-wrap:anywhere]">{children}</dd>
  </div>
);

/** Aviso de óbito ou de "não contatar": vale para a pessoa, por isso fica no topo do cartão. */
const RestrictionNotice = ({ restriction }) => {
  const deceased = restriction.kind === 'deceased';
  const date = formatDay(restriction.at);
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-md px-3 py-2.5 text-sm',
        deceased ? 'bg-danger-soft text-danger-soft-foreground' : 'bg-warning-soft text-warning-soft-foreground',
      )}
    >
      <Ban className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-0.5">
        <p className="font-medium">{date ? `${restriction.title} em ${date}` : restriction.title}</p>
        <p className="text-xs">{restriction.description}</p>
      </div>
    </div>
  );
};

/** Uma margem (produto) do vínculo: valor livre ou estado em destaque, depois total, reservada, competência e idade. */
const MarginRow = ({ vinculo, margin, now, restriction, renderMarginAction }) => {
  const displayMargin = isFatorcardBenefitMargin(vinculo, margin) ? { ...margin, product: 'BENEFIT_WITHDRAWAL' } : margin;
  const view = describeMargin(displayMargin, now);
  // Ponto de encaixe da ação por produto (ex.: "Simular"): quem monta o cartão decide o que renderizar aqui.
  const action = renderMarginAction ? renderMarginAction({ vinculo, margin, view, restriction }) : null;

  return (
    <li className="space-y-1 py-2.5 first:pt-0 last:pb-0" data-margin-product={view.product ?? undefined}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{view.productLabel}</p>
          <p className={cn('text-lg font-semibold leading-6 tabular-nums', HEADLINE_TONE[view.tone] ?? HEADLINE_TONE.neutral)}>
            {view.headline}
            {view.usable ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">livre</span> : null}
            {view.availableDetail ? (
              <span className="ml-1.5 text-xs font-normal tabular-nums text-muted-foreground">{view.availableDetail}</span>
            ) : null}
          </p>
        </div>
        {action ? (
          <div className="shrink-0" data-slot="margin-product-action">
            {action}
          </div>
        ) : null}
      </div>
      {view.hint ? <p className="text-xs text-muted-foreground">{view.hint}</p> : null}
      {view.total || view.reserved ? (
        <dl className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted-foreground">
          {view.total ? (
            <div className="flex gap-1">
              <dt>Total</dt>
              <dd className="tabular-nums text-foreground">{view.total}</dd>
            </div>
          ) : null}
          {view.reserved ? (
            <div className="flex gap-1">
              <dt>Reservada</dt>
              <dd className="tabular-nums text-foreground">{view.reserved}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        {view.referencePeriod ? <span className="tabular-nums">Competência {view.referencePeriod} ·</span> : null}
        {view.ageLabel ? (
          <span
            className={cn('tabular-nums', view.stale && 'font-medium text-warning-soft-foreground')}
            title={formatDayTime(view.observedAt) ?? undefined}
          >
            {view.ageLabel}
          </span>
        ) : (
          <span>Data da leitura não informada</span>
        )}
      </p>
    </li>
  );
};

/** Pedido de nova leitura: botão, situação do pedido já feito (inclusive depois de recarregar) e recusas. */
const RefreshRequest = ({ vinculo, now, feedback, onRequestRefresh }) => {
  const request = resolveRefreshRequest(vinculo, now);
  const submitting = feedback?.status === 'submitting';
  const conflict = feedback?.status === 'conflict';
  const requestedAt = formatDayTime(request.requestedAt);
  const pending = request.status === 'pending';

  return (
    <div className="space-y-1.5" data-slot="margin-refresh">
      {pending ? (
        <p className="flex items-start gap-1.5 text-xs text-foreground" role="status">
          <Clock className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>
            Nova leitura pedida{requestedAt ? ` em ${requestedAt}` : ''}. A margem atualiza aqui quando a operação do Margens
            concluir a consulta.
          </span>
        </p>
      ) : (
        <>
          {request.status === 'overdue' ? (
            <p className="text-xs text-muted-foreground" role="status">
              Pedido de {requestedAt ?? 'nova leitura'} ainda sem leitura nova.
            </p>
          ) : null}
          {conflict ? null : (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={submitting || typeof onRequestRefresh !== 'function'}
              onClick={() => onRequestRefresh?.(vinculo)}
            >
              {submitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              {submitting ? 'Pedindo…' : request.status === 'overdue' ? 'Pedir de novo' : 'Pedir nova leitura'}
            </Button>
          )}
        </>
      )}
      {conflict ? (
        <p className="text-xs font-medium text-warning-soft-foreground" role="alert">
          Já existe um pedido de nova leitura para este vínculo nas últimas 24 h. Aguarde a operação do Margens concluir a
          consulta.
        </p>
      ) : null}
      {feedback?.status === 'error' ? (
        <p className="text-xs font-medium text-destructive" role="alert">
          Não foi possível pedir a nova leitura. {feedback.message}
        </p>
      ) : null}
      {pending ? null : <p className="text-xs text-muted-foreground">{REFRESH_HELP}</p>}
    </div>
  );
};

const VinculoBlock = ({ vinculo, now, restriction, feedback, onRequestRefresh, renderMarginAction, framed }) => {
  const titleId = useId();
  const margins = useMemo(() => sortMargins(vinculo.margins), [vinculo.margins]);
  const suppression = describeVinculoSuppression(vinculo);
  const admission = formatCivilDate(vinculo.admissionDate);
  const convenio = vinculo.convenio?.name || 'Convênio não informado';
  const hasStale = margins.some((margin) => describeMargin(margin, now).stale);
  // Sem possibilidade de contato, uma leitura nova só geraria trabalho para a operação do Margens.
  const canRequestRefresh = !suppression && !restriction;

  return (
    <article
      aria-labelledby={titleId}
      className={cn('space-y-3', framed && 'rounded-md border border-border bg-surface p-3')}
      data-vinculo-id={vinculo.id}
    >
      <header className="space-y-1">
        <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
          <h4 id={titleId} className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {convenio}
          </h4>
          {suppression ? (
            <Badge variant={suppression.kind === 'deceased' ? 'destructive' : 'warning'}>{suppression.label}</Badge>
          ) : null}
        </div>
        {vinculo.orgSeen ? <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{vinculo.orgSeen}</p> : null}
      </header>

      <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
        <Detail label="Matrícula">
          <span className="tabular-nums">{vinculo.matricula || '—'}</span>
        </Detail>
        {vinculo.situation ? <Detail label="Situação">{vinculo.situation}</Detail> : null}
        {admission ? (
          <Detail label="Admissão">
            <span className="tabular-nums">{admission}</span>
          </Detail>
        ) : null}
        {vinculo.lotacao ? <Detail label="Lotação">{vinculo.lotacao}</Detail> : null}
      </dl>

      {margins.length > 0 ? (
        <ul className="divide-y divide-border border-t border-border pt-2.5">
          {margins.map((margin) => (
            <MarginRow
              key={margin.product}
              vinculo={vinculo}
              margin={margin}
              now={now}
              restriction={restriction}
              renderMarginAction={renderMarginAction}
            />
          ))}
        </ul>
      ) : (
        <p className="border-t border-border pt-2.5 text-sm text-muted-foreground">Nenhuma margem lida para este vínculo.</p>
      )}

      {hasStale ? (
        <p className="flex items-start gap-1.5 rounded-md bg-warning-soft px-2.5 py-2 text-xs text-warning-soft-foreground" role="note">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Leitura com mais de {MARGIN_STALE_AFTER_DAYS} dias: a margem pode ter mudado. Confirme antes de combinar valores.
          </span>
        </p>
      ) : null}

      {canRequestRefresh ? (
        <RefreshRequest vinculo={vinculo} now={now} feedback={feedback} onRequestRefresh={onRequestRefresh} />
      ) : null}
    </article>
  );
};

/**
 * Cartão de margem consignável do contato: um bloco por vínculo, uma linha por produto.
 *
 * Só apresentação: os dados chegam por `data` (forma de `normalizeVinculos`) e o pedido de nova leitura sai por
 * `onRequestRefresh(vinculo)`. Sem vínculo, o cartão não aparece. Enquanto carrega também não: a maioria dos
 * contatos não tem vínculo, e um esqueleto que some só faria o painel piscar.
 *
 * `renderMarginAction({ vinculo, margin, view, restriction })` é o ponto de encaixe de uma ação por produto
 * (a simulação de crédito entra aqui); o que ele devolver aparece à direita do valor.
 */
const MarginCard = ({
  data = null,
  status = 'ready',
  error = null,
  onRetry = undefined,
  onRequestRefresh = undefined,
  refreshFeedback = {},
  renderMarginAction = undefined,
  now = undefined,
  framed = false,
  className = undefined,
}) => {
  const titleId = useId();
  const reference = now ?? Date.now();
  const items = Array.isArray(data?.items) ? data.items : [];
  const restriction = useMemo(() => resolveContactRestriction(data), [data]);

  if (status === 'error' && items.length === 0) {
    // Contato inexistente ou sem permissão: não há o que mostrar nem o que tentar de novo.
    if (error?.status === 404 || error?.status === 403) return null;
    return (
      <section aria-labelledby={titleId} className={cn('space-y-2', className)} data-slot="margin-card">
        <h3 id={titleId} className="text-sm font-semibold text-foreground">
          Margem consignável
        </h3>
        <div role="alert" className="space-y-2 rounded-md border border-border bg-surface px-3 py-2.5">
          <p className="text-sm text-foreground">Não foi possível carregar os vínculos e as margens.</p>
          <p className="text-xs text-muted-foreground">{getFriendlyErrorMessage(error)}</p>
          {onRetry ? (
            <Button type="button" variant="outline" size="xs" onClick={onRetry}>
              <RotateCw aria-hidden="true" />
              Tentar novamente
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  if (items.length === 0) return null;

  const multiple = items.length > 1;

  return (
    <section aria-labelledby={titleId} className={cn('space-y-3', className)} data-slot="margin-card">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id={titleId} className="text-sm font-semibold text-foreground">
          Margem consignável
        </h3>
        <span className="text-xs text-muted-foreground">{multiple ? `${items.length} vínculos · Margens` : 'Margens'}</span>
      </div>
      {restriction ? <RestrictionNotice restriction={restriction} /> : null}
      <div className={cn(multiple || framed ? 'space-y-3' : null)}>
        {items.map((vinculo) => (
          <VinculoBlock
            key={vinculo.id}
            vinculo={vinculo}
            now={reference}
            restriction={restriction}
            feedback={refreshFeedback?.[vinculo.id] ?? null}
            onRequestRefresh={onRequestRefresh}
            renderMarginAction={renderMarginAction}
            framed={multiple || framed}
          />
        ))}
      </div>
    </section>
  );
};

export default MarginCard;

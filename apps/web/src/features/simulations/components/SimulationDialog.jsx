import { useId, useMemo, useState } from 'react';
import { AlertTriangle, Ban, Clock, Copy, Loader2, MessageSquareText, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { CREDIT_SIMULATION_DISCLAIMER, CREDIT_SIMULATION_LIMITS } from '@ticketz/contracts';

import { Badge } from '@/components/ui/badge.jsx';
import { Button } from '@/components/ui/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { useClipboard } from '@/hooks/use-clipboard.js';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { cn } from '@/lib/utils.js';
import { useMarginRefreshRequest } from '@/features/margens/hooks/useMarginRefreshRequest.js';
import { MARGIN_STALE_AFTER_DAYS, formatDayTime, resolveRefreshRequest } from '@/features/margens/lib/margins.js';
import { formatCentsBRL } from '@/features/margens/lib/money.js';

import { useCreateSimulation, useRateTables, useVinculoSimulations } from '../hooks/useSimulations.js';
import {
  DEFAULT_TERM_MONTHS,
  buildSimulationMessage,
  describeRateTable,
  describeSimulationError,
  describeSimulationOrigin,
  describeSimulationTerms,
  evaluateSimulationForm,
  formatCentsInput,
  installmentForDesiredAmount,
} from '../lib/simulation.js';

const MANUAL = 'manual';
const SELECT_CLASS =
  'h-9 w-full min-w-0 rounded-md border border-input bg-surface px-2 text-sm text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const Field = ({ id, label, error = null, help = null, children }) => (
  <div className="min-w-0 space-y-1.5">
    <Label htmlFor={id}>{label}</Label>
    {children}
    {error ? (
      <p id={`${id}-error`} className="text-xs font-medium text-destructive" role="alert">
        {error}
      </p>
    ) : help ? (
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        {help}
      </p>
    ) : null}
  </div>
);

const describedBy = (id, { error, help }) => (error ? `${id}-error` : help ? `${id}-help` : undefined);

/** Margem lida há mais de 30 dias: avisa e oferece o pedido de nova leitura (o mesmo do cartão de margem). */
export const StaleMarginNotice = ({ contactId, vinculo, ageLabel }) => {
  const refresh = useMarginRefreshRequest(contactId);
  const request = resolveRefreshRequest(vinculo);
  const requestedAt = formatDayTime(request.requestedAt);
  const conflict = refresh.isError && refresh.error?.status === 409;

  return (
    <div className="space-y-2 rounded-md bg-warning-soft px-3 py-2.5 text-sm text-warning-soft-foreground" role="note" data-slot="stale-margin">
      <p className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          <span className="font-medium">Margem desatualizada.</span> {ageLabel ?? `Lida há mais de ${MARGIN_STALE_AFTER_DAYS} dias`}: ela pode ter
          mudado no portal. Dá para simular, mas a simulação fica marcada como feita sobre margem desatualizada.
        </span>
      </p>
      {request.status === 'pending' || conflict ? (
        <p className="flex items-start gap-1.5 text-xs" role="status">
          <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Nova leitura pedida{requestedAt ? ` em ${requestedAt}` : ''}. A margem atualiza quando a operação do Margens concluir a consulta.
          </span>
        </p>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate({ vinculoId: vinculo.id })}
        >
          {refresh.isPending ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
          {refresh.isPending ? 'Pedindo…' : 'Pedir nova leitura'}
        </Button>
      )}
      {refresh.isError && !conflict ? (
        <p className="text-xs font-medium" role="alert">
          Não foi possível pedir a nova leitura. {getFriendlyErrorMessage(refresh.error, 'Tente de novo em instantes.')}
        </p>
      ) : null}
    </div>
  );
};

const ResultPanel = ({ result }) => (
  <div className="rounded-md border border-border bg-surface px-3 py-3" aria-live="polite" data-slot="simulation-result">
    {result ? (
      <dl className="space-y-2">
        <div>
          <dt className="text-xs text-muted-foreground">Valor liberado estimado</dt>
          <dd className="text-2xl font-semibold leading-8 tabular-nums text-foreground" data-testid="simulation-released">
            {formatCentsBRL(result.releasedCents)}
          </dd>
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Total das parcelas</dt>
            <dd className="tabular-nums text-foreground" data-testid="simulation-total">
              {formatCentsBRL(result.totalPaidCents)}
            </dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Juros totais</dt>
            <dd className="tabular-nums text-foreground" data-testid="simulation-interest">
              {formatCentsBRL(result.totalInterestCents)}
            </dd>
          </div>
        </div>
      </dl>
    ) : (
      <p className="text-sm text-muted-foreground">Preencha a parcela, o prazo e a taxa para ver o valor liberado.</p>
    )}
  </div>
);

/** Histórico das simulações do vínculo, da mais nova para a mais antiga. */
export const SimulationHistory = ({ query, onUse, useLabel, UseIcon, useDisabled, onlyBenefit = false }) => {
  const titleId = useId();
  const items = (query.data ?? []).filter((simulation) => !onlyBenefit || simulation.fatorcard);
  return (
    <section aria-labelledby={titleId} className="space-y-2" data-slot="simulation-history">
      <h3 id={titleId} className="text-sm font-medium text-foreground">
        Simulações anteriores deste vínculo
      </h3>
      {query.isLoading ? (
        <Skeleton className="h-10 w-full" />
      ) : query.isError ? (
        <p className="text-xs text-muted-foreground" role="alert">
          Não foi possível carregar o histórico.{' '}
          <button type="button" className="underline" onClick={() => void query.refetch()}>
            Tentar de novo
          </button>
        </p>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nenhuma simulação salva para este vínculo.</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {items.map((simulation) => (
            <li key={simulation.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-foreground">
                  <span className="font-medium tabular-nums">{formatCentsBRL(simulation.releasedCents)}</span>{' '}
                  <span className="tabular-nums text-muted-foreground">· {describeSimulationTerms(simulation)}</span>
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                  <span className="tabular-nums">{describeSimulationOrigin(simulation)}</span>
                  {simulation.margin?.availability === 'BLOCKED' ? <Badge variant="warning">Margem bloqueada</Badge> : null}
                  {simulation.margin?.stale ? <Badge variant="warning">Margem desatualizada</Badge> : null}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={useDisabled}
                aria-label={`${useLabel}: simulação de ${formatCentsBRL(simulation.releasedCents)}`}
                onClick={() => onUse(simulation)}
              >
                <UseIcon aria-hidden="true" />
                {useLabel}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

/**
 * Diálogo de simulação do empréstimo consignado de UM vínculo.
 *
 * O resultado é calculado ao vivo com a mesma função que o servidor usa para gravar. A parcela vem preenchida com a
 * margem livre e não pode passar dela (o servidor também recusa). "Levar à mensagem" salva a simulação e coloca o
 * resumo no campo de resposta da conversa para o atendente revisar: nada é enviado daqui.
 *
 * `onUseInMessage(text)` só existe dentro de uma conversa; `messageBlock` é o bloqueio de contato que o campo de
 * resposta já aplica (óbito, contato bloqueado, não contatar com a janela fechada).
 */
const SimulationDialog = ({ open, onOpenChange, contactId, vinculo, margin, view, onUseInMessage = undefined, messageBlock = null }) => {
  const baseId = useId();
  const clipboard = useClipboard();
  const tablesQuery = useRateTables({ enabled: open });
  const historyQuery = useVinculoSimulations(contactId, vinculo?.id, { enabled: open });
  const create = useCreateSimulation(contactId);

  const tables = useMemo(() => (tablesQuery.data ?? []).filter((table) => table.isActive !== false), [tablesQuery.data]);
  const marginAvailableCents = margin?.availableCents ?? null;

  const [installmentText, setInstallmentText] = useState(() => formatCentsInput(marginAvailableCents));
  const [termText, setTermText] = useState(null);
  const [rateChoice, setRateChoice] = useState(null);
  const [rateText, setRateText] = useState('');
  const [bankText, setBankText] = useState('');
  const [desiredText, setDesiredText] = useState('');
  const [desiredError, setDesiredError] = useState(null);
  const [saved, setSaved] = useState(null);
  const [saveError, setSaveError] = useState(null);

  // Sem escolha feita: a primeira tabela ativa; se o atendente já digitou uma taxa, fica na taxa digitada.
  const choice = rateChoice ?? (rateText.trim() ? MANUAL : tables[0]?.id ?? MANUAL);
  const rateTable = choice === MANUAL ? null : tables.find((table) => table.id === choice) ?? null;
  const manual = !rateTable;
  // Prazo ainda não tocado: 84 meses, ajustado ao intervalo da tabela escolhida.
  const effectiveTermText =
    termText ??
    String(
      clamp(
        DEFAULT_TERM_MONTHS,
        rateTable?.minTermMonths ?? CREDIT_SIMULATION_LIMITS.minTermMonths,
        rateTable?.maxTermMonths ?? CREDIT_SIMULATION_LIMITS.maxTermMonths,
      ),
    );

  const evaluation = useMemo(
    () => evaluateSimulationForm({ installmentText, termText: effectiveTermText, rateText, rateTable, marginAvailableCents }),
    [effectiveTermText, installmentText, marginAvailableCents, rateTable, rateText],
  );
  const { errors, aboveMargin, result, canSave } = evaluation;
  const marginLabel = formatCentsBRL(marginAvailableCents);
  const installmentError = aboveMargin
    ? `A parcela passa da margem livre (${marginLabel}). O desconto em folha não pode ser maior que a margem.`
    : errors.installment ?? null;

  const inConversation = typeof onUseInMessage === 'function';
  const messageBlocked = Boolean(messageBlock);
  const saving = create.isPending;

  const resetFeedback = () => {
    setSaved(null);
    setSaveError(null);
  };

  const takeToMessage = (simulation) => {
    if (!inConversation || messageBlocked) return false;
    const accepted = onUseInMessage(buildSimulationMessage(simulation));
    if (accepted === false) {
      toast.error('Não foi possível levar o resumo ao campo de mensagem', {
        description: 'A resposta está bloqueada para este contato.',
      });
      return false;
    }
    toast.success('Resumo no campo de mensagem', { description: 'Revise o texto antes de enviar.' });
    onOpenChange(false);
    return true;
  };

  const handleSave = async ({ andUse = false } = {}) => {
    if (!canSave || saving || !evaluation.input) return;
    resetFeedback();
    try {
      const simulation = await create.mutateAsync({
        vinculoId: vinculo.id,
        product: margin.product,
        installmentCents: evaluation.input.installmentCents,
        termMonths: evaluation.input.termMonths,
        monthlyRateBps: evaluation.input.monthlyRateBps,
        ...(rateTable ? { rateTableId: rateTable.id } : bankText.trim() ? { bank: bankText.trim() } : {}),
      });
      setSaved(simulation);
      if (andUse) takeToMessage(simulation);
    } catch (error) {
      setSaveError(describeSimulationError(error) ?? getFriendlyErrorMessage(error, 'Não foi possível salvar a simulação.'));
    }
  };

  const handleDesired = () => {
    const needed = installmentForDesiredAmount({ desiredText, termText: effectiveTermText, rateText, rateTable });
    if (needed === null) {
      setDesiredError('Informe o valor desejado em reais, com prazo e taxa preenchidos.');
      return;
    }
    setDesiredError(null);
    resetFeedback();
    setInstallmentText(formatCentsInput(needed));
  };

  const ids = {
    installment: `${baseId}-installment`,
    term: `${baseId}-term`,
    table: `${baseId}-table`,
    rate: `${baseId}-rate`,
    bank: `${baseId}-bank`,
    desired: `${baseId}-desired`,
  };
  const termHelp = rateTable ? `De ${rateTable.minTermMonths} a ${rateTable.maxTermMonths} meses nesta tabela.` : null;
  const installmentHelp = marginLabel ? `Até ${marginLabel}, a margem livre deste produto.` : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Simular empréstimo consignado</DialogTitle>
          <DialogDescription>
            {[vinculo?.convenio?.name, vinculo?.matricula ? `matrícula ${vinculo.matricula}` : null].filter(Boolean).join(' · ') ||
              'Vínculo do contato'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <p className="text-sm text-foreground" data-slot="simulation-margin">
            Margem livre: <span className="font-semibold tabular-nums">{marginLabel ?? '—'}</span>
            {view?.ageLabel ? <span className="text-muted-foreground"> · {view.ageLabel}</span> : null}
          </p>

          {view?.stale ? <StaleMarginNotice contactId={contactId} vinculo={vinculo} ageLabel={view.ageLabel} /> : null}

          <form
            className="space-y-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id={ids.installment} label="Parcela (R$)" error={installmentError} help={installmentHelp}>
                <Input
                  id={ids.installment}
                  inputMode="decimal"
                  autoComplete="off"
                  value={installmentText}
                  aria-invalid={Boolean(installmentError)}
                  aria-describedby={describedBy(ids.installment, { error: installmentError, help: installmentHelp })}
                  onChange={(event) => {
                    setInstallmentText(event.target.value);
                    resetFeedback();
                  }}
                  className="tabular-nums"
                />
              </Field>
              <Field id={ids.term} label="Prazo (meses)" error={errors.term ?? null} help={termHelp}>
                <Input
                  id={ids.term}
                  inputMode="numeric"
                  autoComplete="off"
                  value={effectiveTermText}
                  aria-invalid={Boolean(errors.term)}
                  aria-describedby={describedBy(ids.term, { error: errors.term, help: termHelp })}
                  onChange={(event) => {
                    setTermText(event.target.value);
                    resetFeedback();
                  }}
                  className="tabular-nums"
                />
              </Field>
            </div>

            <Field
              id={ids.table}
              label="Tabela de taxa"
              help={
                tablesQuery.isError
                  ? 'Não foi possível carregar as tabelas. Você pode digitar a taxa.'
                  : !tablesQuery.isLoading && tables.length === 0
                    ? 'Nenhuma tabela cadastrada. Um administrador pode criar em Configurações → Margens.'
                    : null
              }
            >
              <select
                id={ids.table}
                className={SELECT_CLASS}
                value={choice}
                aria-describedby={describedBy(ids.table, { help: tablesQuery.isError || (!tablesQuery.isLoading && tables.length === 0) })}
                onChange={(event) => {
                  setRateChoice(event.target.value);
                  // Outra tabela, outro intervalo de prazo: volta ao prazo padrão ajustado a ela.
                  setTermText(null);
                  resetFeedback();
                }}
              >
                {tables.map((table) => (
                  <option key={table.id} value={table.id}>
                    {describeRateTable(table)}
                  </option>
                ))}
                <option value={MANUAL}>Digitar a taxa</option>
              </select>
            </Field>

            {manual ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field id={ids.rate} label="Taxa (% ao mês)" error={rateText.trim() ? errors.rate ?? null : null} help="Só os juros, como 1,80.">
                  <Input
                    id={ids.rate}
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="1,80"
                    value={rateText}
                    aria-invalid={Boolean(rateText.trim() && errors.rate)}
                    aria-describedby={describedBy(ids.rate, { error: rateText.trim() ? errors.rate : null, help: true })}
                    onChange={(event) => {
                      setRateText(event.target.value);
                      resetFeedback();
                    }}
                    className="tabular-nums"
                  />
                </Field>
                <Field id={ids.bank} label="Banco (opcional)">
                  <Input
                    id={ids.bank}
                    autoComplete="off"
                    maxLength={120}
                    value={bankText}
                    onChange={(event) => {
                      setBankText(event.target.value);
                      resetFeedback();
                    }}
                  />
                </Field>
              </div>
            ) : null}

            <Field
              id={ids.desired}
              label="Ou parta do valor que o cliente quer (R$)"
              error={desiredError}
              help="Calcula a parcela necessária, arredondada para cima, e preenche o campo Parcela."
            >
              <div className="flex gap-2">
                <Input
                  id={ids.desired}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="10.000,00"
                  value={desiredText}
                  aria-invalid={Boolean(desiredError)}
                  aria-describedby={describedBy(ids.desired, { error: desiredError, help: true })}
                  onChange={(event) => {
                    setDesiredText(event.target.value);
                    setDesiredError(null);
                  }}
                  className="tabular-nums"
                />
                <Button type="button" variant="outline" onClick={handleDesired} disabled={!desiredText.trim()}>
                  Calcular parcela
                </Button>
              </div>
            </Field>

            <ResultPanel result={result} />

            <p className="text-xs text-muted-foreground" data-slot="simulation-disclaimer">
              {CREDIT_SIMULATION_DISCLAIMER}
            </p>

            {saveError ? (
              <p className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground" role="alert">
                {saveError}
              </p>
            ) : null}
            {saved ? (
              <p className="text-sm text-foreground" role="status">
                Simulação salva{saved.margin?.stale ? ', marcada como feita sobre margem desatualizada' : ''}.
              </p>
            ) : null}
            {inConversation && messageBlocked ? (
              <p className={cn('flex items-start gap-2 text-xs text-muted-foreground')} data-slot="simulation-message-block">
                <Ban className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  <span className="font-medium text-foreground">{messageBlock.title ?? 'Contato indisponível para mensagens'}.</span> O resumo
                  não pode ser levado ao campo de mensagem; a simulação pode ser salva.
                </span>
              </p>
            ) : null}

            <DialogFooter>
              <Button type="submit" variant={inConversation && !messageBlocked ? 'outline' : 'default'} disabled={!canSave || saving}>
                {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                Salvar simulação
              </Button>
              {inConversation ? (
                <Button type="button" disabled={!canSave || saving || messageBlocked} onClick={() => void handleSave({ andUse: true })}>
                  <MessageSquareText aria-hidden="true" />
                  Salvar e levar à mensagem
                </Button>
              ) : null}
            </DialogFooter>
          </form>

          <SimulationHistory
            query={historyQuery}
            useLabel={inConversation ? 'Levar à mensagem' : 'Copiar resumo'}
            UseIcon={inConversation ? MessageSquareText : Copy}
            useDisabled={inConversation && messageBlocked}
            onUse={(simulation) => {
              if (inConversation) {
                takeToMessage(simulation);
              } else {
                void clipboard.copy(buildSimulationMessage(simulation), { successMessage: 'Resumo copiado.' });
              }
            }}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default SimulationDialog;

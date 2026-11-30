import { useId, useState } from 'react';
import { AlertTriangle, Copy, Loader2, MessageSquareText } from 'lucide-react';
import { toast } from 'sonner';
import { CREDIT_SIMULATION_LIMITS } from '@ticketz/contracts';

import { Button } from '@/components/ui/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { formatCivilDate } from '@/features/margens/lib/margins.js';
import { formatCentsBRL, parseBRLToCents } from '@/features/margens/lib/money.js';
import { useClipboard } from '@/hooks/use-clipboard.js';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

import { useCreateSimulation, useFatorcardOptions, useVinculoSimulations } from '../hooks/useSimulations.js';
import { buildSimulationMessage, FATORCARD_BENEFIT_DISCLAIMER, formatCentsInput, formatFatorcardRate } from '../lib/simulation.js';
import { SimulationHistory, StaleMarginNotice } from './SimulationDialog.jsx';

const { maxInstallmentCents } = CREDIT_SIMULATION_LIMITS;

const BenefitSimulationDialog = ({ open, onOpenChange, contactId, vinculo, margin, view, onUseInMessage, messageBlock }) => {
  const id = useId();
  const optionQuery = useFatorcardOptions(contactId, vinculo.id, open);
  const history = useVinculoSimulations(contactId, vinculo.id, { enabled: open });
  const create = useCreateSimulation(contactId);
  const clipboard = useClipboard();
  const [optionId, setOptionId] = useState(null);
  const [installmentText, setInstallmentText] = useState(null);
  const [saved, setSaved] = useState(null);
  const [saveError, setSaveError] = useState(null);

  const catalog = optionQuery.data;
  const options = catalog?.options ?? [];
  const currentMargin = catalog?.margin ?? margin;
  const blocked = currentMargin.availability === 'BLOCKED';
  const marginCents = currentMargin.availableCents;
  const option = options.find((entry) => entry.id === optionId)
    ?? options.find((entry) => entry.table === 'Normal' && entry.termMonths === 72)
    ?? options.find((entry) => entry.termMonths === 72)
    ?? options[0];
  const displayedInstallment = installmentText ?? formatCentsInput(marginCents);
  const installmentCents = parseBRLToCents(displayedInstallment);
  const validInstallment = Number.isSafeInteger(installmentCents) && installmentCents > 0
    && installmentCents <= Math.min(marginCents, maxInstallmentCents);
  const releasedCents = option && validInstallment ? Math.round(installmentCents / option.coefficient) : null;
  const belowMinimum = releasedCents !== null && releasedCents < option.minimumReleasedCents;
  const canSave = !optionQuery.isError && !optionQuery.isFetching && !create.isPending && releasedCents !== null && !belowMinimum;
  const inConversation = typeof onUseInMessage === 'function';

  const clearFeedback = () => {
    setSaved(null);
    setSaveError(null);
  };

  const takeToMessage = (simulation) => {
    if (!inConversation || messageBlock) return;
    if (onUseInMessage(buildSimulationMessage(simulation)) === false) {
      toast.error('Não foi possível levar o resumo ao campo de mensagem.');
      return;
    }
    toast.success('Resumo no campo de mensagem', { description: 'Revise o texto antes de enviar.' });
    onOpenChange(false);
  };

  const save = async (andUse = false) => {
    if (!canSave) return;
    clearFeedback();
    try {
      const simulation = await create.mutateAsync({
        vinculoId: vinculo.id,
        product: 'BENEFIT_WITHDRAWAL',
        installmentCents,
        termMonths: option.termMonths,
        fatorcard: {
          optionId: option.id,
          catalogVersion: catalog.catalogVersion,
          simulationDate: catalog.simulationDate,
          marginAvailability: currentMargin.availability,
        },
      });
      setSaved(simulation);
      if (andUse) takeToMessage(simulation);
    } catch (error) {
      setSaveError(getFriendlyErrorMessage(error, 'Não foi possível salvar a simulação.'));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Simular Cartão Benefício — Saque</DialogTitle>
          <DialogDescription>
            {[vinculo.convenio?.name, vinculo.matricula && `matrícula ${vinculo.matricula}`].filter(Boolean).join(' · ')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <p className="text-sm">
            {blocked ? 'Margem informada pelo portal' : 'Margem livre'} <strong className="ml-1 tabular-nums">{formatCentsBRL(marginCents) ?? '—'}</strong>
          </p>
          {blocked ? (
            <p role="note" className="flex gap-2 rounded-md bg-warning-soft px-3 py-2.5 text-sm text-warning-soft-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span><strong>Margem bloqueada no portal.</strong> A contratação depende da liberação da margem.</span>
            </p>
          ) : null}
          {(currentMargin.stale ?? view?.stale) ? <StaleMarginNotice contactId={contactId} vinculo={vinculo} ageLabel={view?.ageLabel} /> : null}

          {optionQuery.isLoading ? <p role="status" className="text-sm text-muted-foreground">Buscando tabelas da Fatorcard…</p> : null}
          {optionQuery.isError ? (
            <div role="alert" className="space-y-2 text-sm">
              <p>{getFriendlyErrorMessage(optionQuery.error, 'Não foi possível carregar as tabelas da Fatorcard.')}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void optionQuery.refetch()}>Tentar de novo</Button>
            </div>
          ) : null}
          {catalog && options.length === 0 ? <p role="status" className="text-sm text-muted-foreground">Nenhuma tabela ativa para este convênio.</p> : null}
          {option && !optionQuery.isError ? (
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-installment`}>Parcela (R$)</Label>
                  <Input
                    id={`${id}-installment`}
                    inputMode="decimal"
                    value={displayedInstallment}
                    aria-invalid={!validInstallment}
                    onChange={(event) => { setInstallmentText(event.target.value); clearFeedback(); }}
                  />
                  {!validInstallment ? (
                    <p role="alert" className="text-xs text-destructive">
                      Informe uma parcela positiva de até {formatCentsBRL(Math.min(marginCents, maxInstallmentCents))}.
                    </p>
                  ) : null}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-option`}>Tabela e prazo</Label>
                  <select
                    id={`${id}-option`}
                    className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={option.id}
                    onChange={(event) => { setOptionId(event.target.value); clearFeedback(); }}
                  >
                    {options.map((entry) => (
                      <option key={entry.id} value={entry.id}>{entry.table} · {entry.termMonths} meses · {formatFatorcardRate(entry.monthlyRateBps)}</option>
                    ))}
                  </select>
                </div>
              </div>

              <dl aria-live="polite" className="space-y-2 rounded-md border border-border bg-surface p-3">
                <div>
                  <dt className="text-xs text-muted-foreground">Saque líquido estimado</dt>
                  <dd className="text-2xl font-semibold tabular-nums">{formatCentsBRL(saved?.releasedCents ?? releasedCents) ?? '—'}</dd>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <div><dt className="inline">Primeiro vencimento </dt><dd className="inline font-medium">{formatCivilDate(option.firstDueDate)}</dd></div>
                  <div><dt className="inline">Catálogo </dt><dd className="inline font-medium">versão {catalog.catalogVersion} · {formatCivilDate(catalog.simulationDate)}</dd></div>
                </div>
              </dl>

              {belowMinimum ? <p role="alert" className="text-sm text-destructive">O saque fica abaixo do mínimo de {formatCentsBRL(option.minimumReleasedCents)}.</p> : null}
              <p className="text-xs text-muted-foreground">{FATORCARD_BENEFIT_DISCLAIMER}</p>
              {saveError ? <p role="alert" className="text-sm text-destructive">{saveError}</p> : null}
              {saved ? <p role="status" className="text-sm">Simulação salva.</p> : null}
              <DialogFooter>
                <Button type="submit" disabled={!canSave}>
                  {create.isPending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                  Salvar simulação
                </Button>
                {inConversation ? (
                  <Button type="button" variant="outline" disabled={!canSave || Boolean(messageBlock)} onClick={() => void save(true)}>
                    <MessageSquareText aria-hidden="true" /> Salvar e levar à mensagem
                  </Button>
                ) : null}
              </DialogFooter>
            </form>
          ) : null}

          <SimulationHistory
            query={history}
            onlyBenefit
            useLabel={inConversation ? 'Levar à mensagem' : 'Copiar resumo'}
            UseIcon={inConversation ? MessageSquareText : Copy}
            useDisabled={inConversation && Boolean(messageBlock)}
            onUse={(simulation) => {
              if (inConversation) takeToMessage(simulation);
              else void clipboard.copy(buildSimulationMessage(simulation), { successMessage: 'Resumo copiado.' });
            }}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default BenefitSimulationDialog;

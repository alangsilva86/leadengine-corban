import { useId, useState } from 'react';
import { Calculator, RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog.jsx';
import { Label } from '@/components/ui/label.jsx';
import { formatCivilDate } from '@/features/margens/lib/margins.js';
import { formatCentsBRL } from '@/features/margens/lib/money.js';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

import { useFatorcardPotential } from '../hooks/useSimulations.js';
import { FATORCARD_BENEFIT_DISCLAIMER } from '../lib/simulation.js';

const EXCLUSION_LABELS = {
  NO_BENEFIT_VINCULO: 'Sem vínculo de cartão benefício saque',
  CONTACT_DECEASED: 'Óbito informado',
  VINCULO_SUPPRESSED: 'Vínculo suprimido',
  MARGIN_UNAVAILABLE: 'Sem valor positivo de margem de saque',
  NO_ACTIVE_TABLE: 'Sem condição vigente para a tabela e o prazo',
  BELOW_MINIMUM: 'Abaixo do valor mínimo da tabela',
};

const SELECT_CLASS = 'h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const countFormatter = new Intl.NumberFormat('pt-BR');
const count = (value) => countFormatter.format(value);
const money = (cents) => formatCentsBRL(cents) ?? '—';

const PotentialGroup = ({ title, data, blocked = false }) => (
  <div className={`rounded-md border border-border p-3 ${blocked ? 'bg-warning-soft text-warning-soft-foreground' : 'bg-surface'}`}>
    <div className="text-sm font-medium">{title}</div>
    <div className="mt-1 text-xl font-semibold tabular-nums">{money(data.releasedCents)}</div>
    <div className="mt-1 text-xs tabular-nums">
      {count(data.simulatedLeads)} {data.simulatedLeads === 1 ? 'lead' : 'leads'} · {money(data.marginCents)} de margem mensal
    </div>
    {data.staleLeads > 0 ? <p className="mt-1 text-xs">{count(data.staleLeads)} com margem desatualizada.</p> : null}
    {blocked ? <p className="mt-1 text-xs">A contratação depende da liberação da margem no portal.</p> : null}
  </div>
);

const FatorcardPotentialDialog = () => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [termMonths, setTermMonths] = useState(72);
  const [table, setTable] = useState('Normal');
  const query = useFatorcardPotential(termMonths, table, open);
  const data = query.data;
  const terms = [...new Set([...(data?.terms ?? []), termMonths])].sort((a, b) => a - b);
  const tables = [...new Set([...(data?.tables ?? []), table])];
  const exclusions = Object.entries(data?.exclusions ?? {}).filter(([, value]) => value > 0);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <Calculator aria-hidden="true" /> Potencial de saque
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Potencial de saque da base de leads</DialogTitle>
          <DialogDescription>Cartão Benefício Fatorcard · Um cenário por lead em toda a base do CRM.</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-table`}>Tabela</Label>
            <select id={`${id}-table`} className={SELECT_CLASS} value={table} onChange={(event) => setTable(event.target.value)}>
              {tables.map((option) => <option key={option}>{option}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-term`}>Prazo</Label>
            <select id={`${id}-term`} className={SELECT_CLASS} value={termMonths} onChange={(event) => setTermMonths(Number(event.target.value))}>
              {terms.map((term) => <option key={term} value={term}>{term} meses</option>)}
            </select>
          </div>
        </div>

        {query.isLoading ? <p role="status" className="text-sm text-muted-foreground">Calculando o potencial da base…</p> : null}
        {query.isError ? (
          <div role="alert" className="space-y-2 text-sm">
            <p>{getFriendlyErrorMessage(query.error, 'Não foi possível calcular o potencial da base.')}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCw aria-hidden="true" /> Tentar de novo
            </Button>
          </div>
        ) : null}
        {data && !query.isError ? (
          <section aria-live="polite" className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {count(data.simulatedLeads)} de {count(data.totalLeads)} leads simulados · Catálogo versão {data.catalogVersion} de {formatCivilDate(data.simulationDate)}
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <PotentialGroup title="Saque estimado com margem disponível" data={data.groups.available} />
              <PotentialGroup title="Saque estimado com margem bloqueada" data={data.groups.blocked} blocked />
            </div>
            {data.agreements?.length > 0 ? (
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-sm">
                  <caption className="sr-only">Potencial de saque por convênio</caption>
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-medium">Convênio</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Disponível</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Bloqueada</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.agreements.map((agreement) => (
                      <tr key={agreement.agreementId}>
                        <th scope="row" className="px-3 py-2 text-left font-medium">{agreement.agreementName}</th>
                        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{money(agreement.groups.available.releasedCents)}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{money(agreement.groups.blocked.releasedCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {exclusions.length > 0 ? (
              <details className="rounded-md border border-border px-3 py-2 text-sm">
                <summary className="cursor-pointer">{count(data.excludedLeads)} leads sem cenário</summary>
                <ul className="mt-2 space-y-1 text-muted-foreground">
                  {exclusions.map(([reason, value]) => <li key={reason}>{count(value)} · {EXCLUSION_LABELS[reason] ?? 'Outras restrições'}</li>)}
                </ul>
              </details>
            ) : null}
            <p className="text-xs text-muted-foreground">{FATORCARD_BENEFIT_DISCLAIMER}</p>
          </section>
        ) : null}
      </DialogContent>
    </Dialog>
  );
};

export default FatorcardPotentialDialog;

import { AlertTriangle, Settings2 } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { Switch } from '@/components/ui/switch.jsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui-kit';
import { formatRelativeShort } from '@/lib/relative-time';
import { TONE_SOFT_CLASSES } from '@/lib/tones';
import { cn } from '@/lib/utils.js';

import { describeFormStatus, formatCount } from '../../lib/forms';
import type { MetaLeadFormView } from '../../types';

type LeadFormsTableProps = {
  forms: MetaLeadFormView[];
  canManage: boolean;
  pendingFormId: string | null;
  onToggle: (form: MetaLeadFormView, enabled: boolean) => void;
  onConfigure: (form: MetaLeadFormView) => void;
};

const StatusChip = ({ status }: { status: string }) => {
  const copy = describeFormStatus(status);
  return <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', TONE_SOFT_CLASSES[copy.tone])}>{copy.label}</span>;
};

const FormIssue = ({ form }: { form: MetaLeadFormView }) =>
  form.issue ? (
    <p className="flex items-start gap-1 text-xs text-warning-soft-foreground">
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
      {form.issue.title}
    </p>
  ) : form.stats.failed > 0 ? (
    <p className="flex items-start gap-1 text-xs text-warning-soft-foreground">
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
      {form.stats.failed === 1 ? '1 lead com falha' : `${form.stats.failed} leads com falha`} — veja em Configurar › Histórico
    </p>
  ) : null;

/** Formulários de uma Página: tabela no desktop, cartões no celular. */
export const LeadFormsTable = ({ forms, canManage, pendingFormId, onToggle, onConfigure }: LeadFormsTableProps) => (
  <>
    <div className="hidden md:block">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="pl-5">Formulário</TableHead>
            <TableHead className="text-right">Leads em 90 dias</TableHead>
            <TableHead className="text-right">Recebidos</TableHead>
            <TableHead>Último lead</TableHead>
            <TableHead>Ligado</TableHead>
            <TableHead className="pr-5 text-right">
              <span className="sr-only">Ações</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {forms.map((form) => (
            <TableRow key={form.id} data-form={form.id}>
              <TableCell className="max-w-[18rem] pl-5">
                <div className="space-y-1">
                  <button
                    type="button"
                    className="block max-w-full truncate text-left font-medium text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                    onClick={() => onConfigure(form)}
                  >
                    {form.name}
                  </button>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusChip status={form.status} />
                  </div>
                  <FormIssue form={form} />
                </div>
              </TableCell>
              <TableCell className="text-right tabular-nums text-muted-foreground">{formatCount(form.leadsCount)}</TableCell>
              <TableCell className="text-right tabular-nums text-muted-foreground">{formatCount(form.stats.received)}</TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground">{formatRelativeShort(form.stats.lastLeadAt) ?? '—'}</TableCell>
              <TableCell>
                <Switch
                  checked={form.enabled}
                  onCheckedChange={(value: boolean) => onToggle(form, value)}
                  disabled={!canManage || pendingFormId === form.id}
                  aria-label={`${form.enabled ? 'Desligar' : 'Ligar'} ${form.name}`}
                />
              </TableCell>
              <TableCell className="pr-5 text-right">
                <Button type="button" size="sm" variant="outline" onClick={() => onConfigure(form)}>
                  <Settings2 aria-hidden="true" />
                  {canManage ? 'Configurar' : 'Ver'}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>

    <ul className="divide-y divide-border md:hidden">
      {forms.map((form) => (
        <li key={form.id} className="space-y-3 p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <p className="truncate font-medium text-foreground">{form.name}</p>
              <StatusChip status={form.status} />
              <FormIssue form={form} />
            </div>
            <Switch
              checked={form.enabled}
              onCheckedChange={(value: boolean) => onToggle(form, value)}
              disabled={!canManage || pendingFormId === form.id}
              aria-label={`${form.enabled ? 'Desligar' : 'Ligar'} ${form.name}`}
            />
          </div>
          <dl className="grid grid-cols-3 gap-2 text-xs">
            <div>
              <dt className="text-muted-foreground">Em 90 dias</dt>
              <dd className="tabular-nums text-foreground">{formatCount(form.leadsCount)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Recebidos</dt>
              <dd className="tabular-nums text-foreground">{formatCount(form.stats.received)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Último lead</dt>
              <dd className="text-foreground">{formatRelativeShort(form.stats.lastLeadAt) ?? '—'}</dd>
            </div>
          </dl>
          <Button type="button" size="sm" variant="outline" className="w-full" onClick={() => onConfigure(form)}>
            {canManage ? 'Configurar' : 'Ver configuração'}
          </Button>
        </li>
      ))}
    </ul>
  </>
);

export const LeadFormsSkeleton = () => (
  <div aria-busy="true" aria-label="Carregando formulários" className="divide-y divide-border">
    {[0, 1, 2].map((index) => (
      <div key={index} className="flex items-center gap-6 px-5 py-4">
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-20" />
        </div>
        <Skeleton className="hidden h-4 w-12 sm:block" />
        <Skeleton className="hidden h-4 w-12 sm:block" />
        <Skeleton className="h-5 w-9 rounded-full" />
        <Skeleton className="hidden h-8 w-24 sm:block" />
      </div>
    ))}
  </div>
);

export default LeadFormsTable;

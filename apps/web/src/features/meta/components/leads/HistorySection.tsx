import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { formatRelativeShort } from '@/lib/relative-time';
import { TONE_SOFT_CLASSES } from '@/lib/tones';
import { cn } from '@/lib/utils.js';

import { useBackfillPreview, useIntakes, useStartBackfill } from '../../hooks/useLeadForms';
import { resolveMetaProblem } from '../../lib/errors';
import { describeIntakeStatus, formatCount } from '../../lib/forms';
import type { MetaLeadFormView } from '../../types';

const formatDay = (value: string | null) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString('pt-BR') : null;
};

/** Histórico: importação opcional dos últimos 90 dias (desligada por padrão) e os últimos recebimentos. */
export const HistorySection = ({ form, canManage }: { form: MetaLeadFormView; canManage: boolean }) => {
  const preview = useBackfillPreview(form.backfilledAt ? null : form.id);
  const intakes = useIntakes(form.id);
  const backfill = useStartBackfill(form.id);
  const [started, setStarted] = useState(false);
  const available = preview.data?.available ?? null;

  const startImport = () => {
    backfill.mutate(undefined, {
      onSuccess: (result) => {
        setStarted(true);
        toast.success('Importação iniciada.', {
          description: `${formatCount(result?.available ?? available ?? 0)} leads entram no CRM nos próximos minutos.`,
        });
      },
      onError: (error) => {
        const problem = resolveMetaProblem(error, 'Não foi possível iniciar a importação');
        toast.error(problem.title, { description: problem.action });
      },
    });
  };

  return (
    <div className="space-y-5">
      <div className="space-y-2 rounded-lg border border-border p-4">
        <p className="text-sm font-medium text-foreground">Leads anteriores</p>
        {form.backfilledAt || started ? (
          <p className="text-sm text-muted-foreground">
            {started
              ? 'Importação em andamento. Os leads aparecem no CRM em alguns minutos.'
              : `Leads dos últimos 90 dias importados em ${formatDay(form.backfilledAt)}.`}
          </p>
        ) : preview.isLoading ? (
          <Skeleton className="h-9 w-72" />
        ) : preview.isError ? (
          <p className="text-sm text-muted-foreground">Não conseguimos contar os leads anteriores agora. Tente mais tarde.</p>
        ) : available === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum lead nos últimos 90 dias para importar.</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Opcional. Você pode importar agora ou depois, a qualquer momento. Contatos que já existem não são duplicados.
            </p>
            {canManage ? (
              <Button type="button" variant="outline" onClick={startImport} disabled={backfill.isPending}>
                {backfill.isPending ? <Loader2 aria-hidden="true" className="animate-spin" /> : <Download aria-hidden="true" />}
                Importar leads dos últimos 90 dias ({formatCount(available)} {available === 1 ? 'encontrado' : 'encontrados'})
              </Button>
            ) : (
              <p className="text-sm text-foreground">{formatCount(available)} leads disponíveis para importar.</p>
            )}
            {!form.enabled ? (
              <p className="text-xs text-muted-foreground">Os leads importados são processados quando o formulário estiver ligado.</p>
            ) : null}
          </>
        )}
      </div>

      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground">Últimos recebidos</p>
        {intakes.isLoading ? (
          <div className="space-y-2" aria-busy="true" aria-label="Carregando recebimentos">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-10 w-full" />
            ))}
          </div>
        ) : (intakes.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum lead recebido ainda. Envie um lead de teste para conferir.</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {(intakes.data ?? []).map((intake) => {
              const status = describeIntakeStatus(intake.status);
              const when = formatRelativeShort(intake.submittedAt);
              return (
                <li key={intake.id} className="space-y-1 px-3 py-2.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', TONE_SOFT_CLASSES[status.tone])}>{status.label}</span>
                    {intake.isTest ? <span className="rounded-full bg-surface-sunken px-2 py-0.5 text-xs text-muted-foreground">Teste</span> : null}
                    {intake.matchedExisting ? (
                      <span className="rounded-full bg-surface-sunken px-2 py-0.5 text-xs text-muted-foreground">Contato existente</span>
                    ) : null}
                    <span className="text-xs text-muted-foreground">{when ?? '—'}</span>
                    {intake.leadId ? (
                      <Link to={`/crm/leads/${encodeURIComponent(intake.leadId)}`} className="ml-auto text-xs text-primary underline-offset-4 hover:underline">
                        Ver lead
                      </Link>
                    ) : null}
                  </div>
                  {intake.issue ? (
                    <p className="text-xs text-danger-soft-foreground">
                      {intake.issue.title}. {intake.issue.action}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};

export default HistorySection;

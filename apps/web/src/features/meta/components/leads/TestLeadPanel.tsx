import { Link } from 'react-router-dom';
import { CheckCircle2, Circle, FlaskConical, Info, Loader2, RotateCw, XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { cn } from '@/lib/utils.js';

import { IssueCallout } from '../IssueCallout';
import useTestLead from '../../hooks/useTestLead';
import { issueToProblem } from '../../lib/errors';
import type { TestLeadProgress } from '../../types';

type TestLeadPanelProps = {
  formId: string;
  canManage: boolean;
  /** Há alterações não salvas: o teste usa a configuração salva. */
  dirty?: boolean;
};

const StepIcon = ({ status, active }: { status: TestLeadProgress['steps'][number]['status']; active: boolean }) => {
  if (status === 'ok') return <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-success" />;
  if (status === 'error') return <XCircle aria-hidden="true" className="size-4 shrink-0 text-danger" />;
  if (active) return <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin text-info" />;
  return <Circle aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />;
};

const STATUS_TEXT = { ok: 'concluído', error: 'com erro', pending: 'aguardando' } as const;

/**
 * "Enviar lead de teste": criamos o lead pela Meta e o lemos como um lead real, etapa por etapa.
 * Diferente do teste da própria Meta, este acusa o bloqueio do Acesso a leads.
 */
export const TestLeadPanel = ({ formId, canManage, dirty = false }: TestLeadPanelProps) => {
  const test = useTestLead({ formId });
  const { phase, progress, problem } = test;
  const running = phase === 'sending' || phase === 'running';
  const firstPending = progress.steps.findIndex((step) => step.status === 'pending');
  const issue = progress.issue ? issueToProblem(progress.issue) : problem;
  const leadsBlocked = (progress.issue?.code ?? problem?.code) === 'LEADS_ACCESS_BLOCKED';

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          Criamos um lead de teste na Meta e o lemos como um lead real. Você vê cada etapa ao vivo.
          {dirty ? ' O teste usa a configuração salva.' : ''}
        </p>
        {canManage ? (
          <Button type="button" variant="outline" onClick={() => void test.send()} disabled={running}>
            {running ? <Loader2 aria-hidden="true" className="animate-spin" /> : <FlaskConical aria-hidden="true" />}
            {running ? 'Testando…' : phase === 'idle' ? 'Enviar lead de teste' : 'Enviar outro lead de teste'}
          </Button>
        ) : null}
      </div>

      {phase !== 'idle' ? (
        <div role="status" aria-live="polite" aria-busy={running} className="space-y-3">
          <ol aria-label="Etapas do lead de teste" className="space-y-2 rounded-lg border border-border p-3">
            {progress.steps.map((step, index) => (
              <li key={step.id} data-step={step.id} data-status={step.status} className="flex items-start gap-2.5 text-sm">
                <span className="mt-0.5">
                  <StepIcon status={step.status} active={running && index === firstPending} />
                </span>
                <span className="min-w-0">
                  <span className={cn(step.status === 'pending' ? 'text-muted-foreground' : 'text-foreground')}>{step.label}</span>
                  <span className="sr-only"> — {STATUS_TEXT[step.status]}</span>
                  {step.detail ? <span className="block text-xs text-muted-foreground">{step.detail}</span> : null}
                </span>
              </li>
            ))}
          </ol>

          {phase === 'done' ? (
            <div className="flex flex-col gap-2 rounded-lg bg-success-soft px-4 py-3 text-sm text-success-soft-foreground sm:flex-row sm:items-center">
              <p className="flex-1 font-medium">Tudo certo! O lead de teste chegou como um lead real.</p>
              <div className="flex gap-2">
                {progress.leadId ? (
                  <Button asChild size="sm" variant="outline">
                    <Link to={`/crm/leads/${encodeURIComponent(progress.leadId)}`}>Ver lead</Link>
                  </Button>
                ) : null}
                {progress.contactId ? (
                  <Button asChild size="sm" variant="ghost">
                    <Link to={`/contacts/${encodeURIComponent(progress.contactId)}`}>Ver contato</Link>
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === 'timeout' ? (
            <IssueCallout
              live="none"
              problem={{
                title: 'O lead de teste está demorando',
                action: 'A Meta às vezes leva alguns minutos. Confira em Histórico daqui a pouco ou tente de novo.',
                technical: test.leadgenId ? `leadgenId: ${test.leadgenId}` : null,
              }}
              actions={
                canManage ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => void test.send()}>
                    <RotateCw aria-hidden="true" />
                    Testar de novo
                  </Button>
                ) : null
              }
            />
          ) : null}

          {phase === 'failed' && issue ? (
            <IssueCallout
              tone="danger"
              problem={issue}
              helpLabel="Abrir na Meta"
              actions={
                canManage ? (
                  <Button type="button" size="sm" variant="ghost" onClick={() => void test.send()}>
                    <RotateCw aria-hidden="true" />
                    {leadsBlocked ? 'Já liberei, testar de novo' : 'Testar de novo'}
                  </Button>
                ) : null
              }
            >
              {leadsBlocked ? (
                <p className="flex items-start gap-1.5 pt-1 text-xs text-foreground/70">
                  <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                  A ferramenta de teste da própria Meta pode mostrar sucesso mesmo com este bloqueio — por isso os leads
                  reais não chegariam. Este teste lê o lead como um lead real.
                </p>
              ) : null}
            </IssueCallout>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export default TestLeadPanel;

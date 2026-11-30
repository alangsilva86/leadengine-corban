import { ExternalLink, Loader2, ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';

import { IssueCallout } from '../IssueCallout';
import type { PopupState } from '../../hooks/useMetaConnectFlow';
import StepLayout from './StepLayout';

type WaitingStepProps = {
  popup: PopupState;
  ready: boolean;
  onReopen: () => void;
  onContinueInTab: () => void;
  onCancel: () => void;
  showStepNumber: boolean;
};

/** Passo 2: o pop-up da Meta está aberto (ou foi bloqueado / fechado). */
export const WaitingStep = ({ popup, ready, onReopen, onContinueInTab, onCancel, showStepNumber }: WaitingStepProps) => {
  const blocked = popup === 'blocked';
  const closed = popup === 'closed';

  const statusText = blocked
    ? 'O navegador bloqueou a janela da Meta.'
    : closed
      ? 'A janela da Meta foi fechada antes de terminar.'
      : 'Aguardando você concluir na janela da Meta…';

  return (
    <StepLayout
      stepKey="waiting"
      stepNumber={showStepNumber ? 2 : null}
      title="Continue na janela da Meta"
      description="Faça o login, marque as Páginas e confirme. Esta tela avança sozinha."
      footer={
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
      }
    >
      <div role="status" aria-live="polite" className="sr-only">
        {statusText}
      </div>

      {blocked || closed ? (
        <IssueCallout
          problem={{
            title: blocked ? 'O navegador bloqueou a janela da Meta' : 'A janela da Meta foi fechada antes de terminar',
            action: blocked
              ? 'Abra de novo ou continue nesta aba: você volta para cá quando terminar.'
              : 'Abra de novo para concluir o login. Nada foi conectado ainda.',
            technical: null,
          }}
          live="none"
          actions={
            <>
              <Button type="button" size="sm" onClick={onReopen} disabled={!ready}>
                <ExternalLink aria-hidden="true" />
                Abrir de novo
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={onContinueInTab}>
                Continuar nesta aba
              </Button>
            </>
          }
        />
      ) : (
        <div className="flex flex-col items-center gap-4 py-8 text-center">
          <span className="relative flex size-14 items-center justify-center rounded-full bg-primary-soft text-primary-soft-foreground">
            <span aria-hidden="true" className="absolute inline-flex size-full animate-ping rounded-full bg-primary-soft opacity-60 motion-reduce:hidden" />
            {ready ? (
              <ShieldCheck aria-hidden="true" className="relative size-7" />
            ) : (
              <Loader2 aria-hidden="true" className="relative size-7 animate-spin" />
            )}
          </span>
          <div className="space-y-1">
            <p className="font-medium text-foreground">{ready ? 'Aguardando a Meta…' : 'Abrindo a Meta…'}</p>
            <p className="mx-auto max-w-xs text-sm text-muted-foreground">
              Se a janela ficou atrás desta, procure-a na barra de tarefas.
            </p>
          </div>
        </div>
      )}

      {!blocked && !closed ? (
        <div className="space-y-2 rounded-lg border border-border bg-surface-sunken p-4 text-sm">
          <p className="font-medium text-foreground">A janela não abriu?</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onReopen} disabled={!ready}>
              Abrir de novo
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={onContinueInTab}>
              Continuar nesta aba
            </Button>
          </div>
        </div>
      ) : null}
    </StepLayout>
  );
};

const CHECKS = ['Sua função em cada Página', 'Instagram vinculado e profissional', 'Acesso às mensagens do Instagram'];

/** Entre o login e a lista: mostramos o que estamos conferindo (checagem real, não texto de ajuda). */
export const LoadingAccountsStep = ({ showStepNumber, purpose }: { showStepNumber: boolean; purpose: 'messaging' | 'leads' }) => (
  <StepLayout
    stepKey="loading"
    stepNumber={showStepNumber ? 3 : null}
    title="Conferindo suas contas…"
    description="Leva só alguns segundos."
  >
    <div role="status" aria-live="polite" aria-busy="true" className="space-y-4">
      <ul className="space-y-2">
        {(purpose === 'leads' ? ['Sua função em cada Página', 'Permissão para ler os leads'] : CHECKS).map((item) => (
          <li key={item} className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden="true" className="size-4 animate-spin text-info" />
            {item}
          </li>
        ))}
      </ul>
      <div className="space-y-3" aria-hidden="true">
        {[0, 1].map((index) => (
          <div key={index} className="flex items-center gap-3 rounded-lg border border-border p-3">
            <Skeleton className="size-10 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-24" />
            </div>
          </div>
        ))}
      </div>
    </div>
  </StepLayout>
);

export default WaitingStep;

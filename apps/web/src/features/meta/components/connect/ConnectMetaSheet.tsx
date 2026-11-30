import { ExternalLink, RotateCw } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Sheet, SheetContent } from '../ui-kit';

import { IssueCallout } from '../IssueCallout';
import type { MetaConnectFlow } from '../../hooks/useMetaConnectFlow';
import type { QueueOption } from '../../hooks/useQueues';
import type { MetaAssetView, MetaLoginPurpose } from '../../types';
import BeforeConnectStep from './BeforeConnectStep';
import ChooseAccountsStep from './ChooseAccountsStep';
import ResultStep from './ResultStep';
import StepLayout from './StepLayout';
import WaitingStep, { LoadingAccountsStep } from './WaitingStep';

type ConnectMetaSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  flow: MetaConnectFlow;
  assets: MetaAssetView[];
  queues: QueueOption[] | undefined;
  queuesLoading: boolean;
  onRecheck: (assetId: string) => Promise<MetaAssetView | null>;
  /** Fim do assistente (Concluir / Configurar formulários). */
  onDone: (purpose: MetaLoginPurpose) => void;
};

/** Folha lateral "Conectar Facebook e Instagram" (4 passos) — também usada para reconectar e liberar leads. */
export const ConnectMetaSheet = ({ open, onOpenChange, flow, assets, queues, queuesLoading, onRecheck, onDone }: ConnectMetaSheetProps) => {
  const { state } = flow;
  const target = state.reconnectAssetId ? assets.find((asset) => asset.id === state.reconnectAssetId) ?? null : null;
  // Reconexão de mensagens é um atalho: sem a numeração de 4 passos.
  const showSteps = !(target && state.purpose === 'messaging');
  const close = () => onOpenChange(false);

  let content;
  switch (state.step) {
    case 'intro':
      content = (
        <BeforeConnectStep
          purpose={state.purpose}
          target={target}
          launching={false}
          onContinue={() => void flow.launch()}
          onCancel={close}
        />
      );
      break;
    case 'waiting':
      content = (
        <WaitingStep
          popup={state.popup}
          ready={Boolean(state.loginUrl)}
          onReopen={flow.reopen}
          onContinueInTab={() => void flow.continueInTab()}
          onCancel={close}
          showStepNumber={showSteps}
        />
      );
      break;
    case 'loadingAccounts':
      content = <LoadingAccountsStep showStepNumber={showSteps} purpose={state.purpose} />;
      break;
    case 'choose':
    case 'saving':
      content = state.authorization ? (
        <ChooseAccountsStep
          authorization={state.authorization}
          purpose={state.purpose}
          assets={assets}
          queues={queues}
          queuesLoading={queuesLoading}
          saving={state.step === 'saving'}
          problem={state.problem}
          targetName={state.targetMissing ? target?.name ?? null : null}
          showStepNumber={showSteps}
          onSubmit={(selections) => void flow.submit(selections)}
          onReviewAccess={flow.reviewAccess}
          onCancel={close}
        />
      ) : (
        <LoadingAccountsStep showStepNumber={showSteps} purpose={state.purpose} />
      );
      break;
    case 'result':
      content = state.result ? (
        <ResultStep
          purpose={state.purpose}
          result={state.result}
          authorization={state.authorization}
          showStepNumber={showSteps}
          onRecheck={onRecheck}
          onDone={() => {
            onDone(state.purpose);
            close();
          }}
        />
      ) : null;
      break;
    case 'error':
    default:
      content = (
        <StepLayout
          stepKey="error"
          stepNumber={showSteps ? 2 : null}
          title="Não deu para concluir a conexão"
          description="Nada foi alterado nas suas contas."
          footer={
            <>
              <Button type="button" variant="ghost" onClick={close}>
                Fechar
              </Button>
              <Button type="button" onClick={() => void flow.launch()}>
                <RotateCw aria-hidden="true" />
                Tentar de novo
              </Button>
            </>
          }
        >
          {state.problem ? (
            <IssueCallout
              problem={state.problem}
              tone="danger"
              actions={
                <Button type="button" size="sm" variant="outline" onClick={() => void flow.continueInTab()}>
                  <ExternalLink aria-hidden="true" />
                  Continuar nesta aba
                </Button>
              }
            />
          ) : null}
        </StepLayout>
      );
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 overflow-y-auto p-0 sm:max-w-[520px]">
        {content}
      </SheetContent>
    </Sheet>
  );
};

export default ConnectMetaSheet;

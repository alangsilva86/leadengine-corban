import { Check, Info, ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';

import { IssueCallout } from '../IssueCallout';
import MetaLoginButton from '../MetaLoginButton';
import type { MetaAssetView, MetaLoginPurpose } from '../../types';
import StepLayout from './StepLayout';

/** Caminho exato no app do Instagram (mesmo texto do catálogo de erros da API). */
export const INSTAGRAM_MESSAGES_PATH =
  'Configurações e atividade › Mensagens e respostas ao story › Controles de mensagens › Ferramentas conectadas › Permitir acesso às mensagens';

type Requirement = { title: string; detail: string };

const MESSAGING_REQUIREMENTS: Requirement[] = [
  {
    title: 'Administrar a Página do Facebook',
    detail: 'Ou ter acesso total a ela pelo portfólio de negócios da Meta.',
  },
  {
    title: 'Instagram profissional vinculado à Página',
    detail: 'Conta comercial ou de criador, vinculada à Página. Sem Instagram, você conecta só o Messenger.',
  },
  {
    title: 'Acesso às mensagens liberado no Instagram',
    detail: `No app do Instagram: ${INSTAGRAM_MESSAGES_PATH}.`,
  },
];

const LEADS_REQUIREMENTS: Requirement[] = [
  {
    title: 'Administrar a Página que tem os anúncios',
    detail: 'Ou ter acesso total a ela pelo portfólio de negócios da Meta.',
  },
  {
    title: 'Acesso a leads liberado para o LeadEngine',
    detail: 'Se a Meta estiver bloqueando, mostramos onde liberar logo depois do login.',
  },
];

type BeforeConnectStepProps = {
  purpose: MetaLoginPurpose;
  /** Ativo sendo reconectado (ou a Página que vai liberar leads). */
  target: MetaAssetView | null;
  launching: boolean;
  onContinue: () => void;
  onCancel: () => void;
};

export const BeforeConnectStep = ({ purpose, target, launching, onContinue, onCancel }: BeforeConnectStepProps) => {
  const isLeads = purpose === 'leads';
  const isReconnect = Boolean(target) && !isLeads;
  const requirements = isLeads ? LEADS_REQUIREMENTS : MESSAGING_REQUIREMENTS;

  const title = isLeads
    ? target
      ? `Liberar leads de ${target.name}`
      : 'Liberar leads dos formulários'
    : isReconnect
      ? `Reconectar ${target?.name}`
      : 'Conectar Facebook e Instagram';

  const description = isLeads
    ? 'Autorize o LeadEngine a ler os leads que chegam pelos formulários de anúncio.'
    : isReconnect
      ? 'Entre com uma conta que administra a Página. Filas, formulários e regras continuam como estão.'
      : 'Receba e responda as mensagens do Messenger e do Instagram Direct na Inbox do seu time.';

  const permissions = isLeads
    ? 'Ver seus formulários de anúncio e ler os leads que chegam por eles. Não alteramos seus anúncios.'
    : 'Ver suas Páginas e ler e responder mensagens do Messenger e do Instagram. Não publicamos nada.';

  return (
    <StepLayout
      stepKey="intro"
      stepNumber={isReconnect ? null : 1}
      title={title}
      description={description}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancelar
          </Button>
          <MetaLoginButton onClick={onContinue} loading={launching}>
            {isReconnect ? 'Reconectar com o Facebook' : 'Continuar com o Facebook'}
          </MetaLoginButton>
        </>
      }
    >
      {isReconnect && target?.issue ? (
        <IssueCallout problem={{ ...target.issue, technical: target.issue.code }} live="none" helpLabel="Ver como resolver" />
      ) : null}

      <section aria-labelledby="meta-requirements-title" className="space-y-3">
        <h3 id="meta-requirements-title" className="text-sm font-semibold text-foreground">
          O que você precisa
        </h3>
        <ul className="space-y-3">
          {requirements.map((item) => (
            <li key={item.title} className="flex gap-3">
              <span
                aria-hidden="true"
                className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-success-soft text-success-soft-foreground"
              >
                <Check className="size-3.5" />
              </span>
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-foreground">{item.title}</p>
                <p className="text-sm text-muted-foreground">{item.detail}</p>
              </div>
            </li>
          ))}
        </ul>
        <p className="flex items-start gap-2 rounded-md bg-info-soft px-3 py-2 text-xs text-info-soft-foreground">
          <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          Não precisa decorar: logo depois do login conferimos cada item para você e mostramos exatamente o que ajustar.
        </p>
      </section>

      <section aria-labelledby="meta-permissions-title" className="space-y-2 rounded-lg border border-border bg-surface-sunken p-4">
        <h3 id="meta-permissions-title" className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ShieldCheck aria-hidden="true" className="size-4 text-success" />
          O que vamos pedir à Meta
        </h3>
        <p className="text-sm text-muted-foreground">{permissions}</p>
      </section>

      {!isReconnect ? (
        <section aria-labelledby="meta-tip-title" className="space-y-1.5">
          <h3 id="meta-tip-title" className="text-sm font-semibold text-foreground">
            Dica
          </h3>
          <p className="text-sm text-muted-foreground">
            Na janela da Meta, <strong className="font-medium text-foreground">marque todas as Páginas</strong>
            {isLeads ? '' : ' e contas do Instagram'} que você quer atender. Você escolhe quais conectar no passo seguinte.
          </p>
        </section>
      ) : null}
    </StepLayout>
  );
};

export default BeforeConnectStep;

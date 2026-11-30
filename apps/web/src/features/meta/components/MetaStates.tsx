import { Check, Lock, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';

import TechnicalDetails from './TechnicalDetails';
import { FacebookIcon, InstagramIcon, MessengerIcon } from './brand-icons';

/** A plataforma ainda não tem o app da Meta configurado: explica quem resolve, sem botões que não funcionam. */
export const MetaNotConfigured = () => (
  <section
    aria-labelledby="meta-not-configured-title"
    className="rounded-xl border border-border bg-surface px-6 py-12 text-center shadow-xs"
  >
    <div className="mx-auto flex max-w-lg flex-col items-center gap-4">
      <div className="flex size-14 items-center justify-center rounded-2xl bg-surface-sunken text-muted-foreground">
        <Lock aria-hidden="true" className="size-6" />
      </div>
      <div className="space-y-2">
        <h2 id="meta-not-configured-title" className="text-lg font-semibold text-foreground">
          A integração com a Meta ainda não foi ativada
        </h2>
        <p className="text-sm text-muted-foreground">
          Quem administra a plataforma LeadEngine precisa configurar o app da Meta uma única vez. Assim que isso for
          feito, esta tela libera a conexão do Messenger, do Instagram e dos formulários de anúncio.
        </p>
      </div>
      <TechnicalDetails text="configured=false · defina META_APP_ID e META_APP_SECRET na API (docs/meta-channels.md §3)" />
    </div>
  </section>
);

const VALUE_POINTS = [
  'Messenger e Instagram Direct na mesma Inbox do WhatsApp',
  'Conversas de anúncio chegam com o anúncio de origem',
  'Leads dos formulários de anúncio viram contatos na hora',
];

/** Primeira vez: proposta de valor + uma ação. */
export const MetaEmptyState = ({ canManage, onConnect }: { canManage: boolean; onConnect: () => void }) => (
  <section
    aria-labelledby="meta-empty-title"
    className="rounded-xl border border-border bg-surface px-6 py-12 text-center shadow-xs sm:py-16"
  >
    <div className="mx-auto flex max-w-xl flex-col items-center gap-6">
      <div aria-hidden="true" className="flex items-center -space-x-2">
        <span className="flex size-12 items-center justify-center rounded-2xl bg-surface shadow-sm ring-1 ring-border">
          <FacebookIcon colored className="size-7" />
        </span>
        <span className="flex size-12 items-center justify-center rounded-2xl bg-surface shadow-sm ring-1 ring-border">
          <MessengerIcon colored className="size-7" />
        </span>
        <span className="flex size-12 items-center justify-center rounded-2xl bg-surface shadow-sm ring-1 ring-border">
          <InstagramIcon colored className="size-7" />
        </span>
      </div>
      <div className="space-y-2">
        <h2 id="meta-empty-title" className="text-xl font-semibold text-foreground">
          Atenda o Facebook e o Instagram junto com o WhatsApp
        </h2>
        <p className="mx-auto max-w-md text-sm text-muted-foreground">
          Conecte suas Páginas e o Instagram profissional. Cada mensagem vira uma conversa na Inbox, na fila que você escolher.
        </p>
      </div>
      <ul className="flex flex-col items-start gap-2 text-left">
        {VALUE_POINTS.map((item) => (
          <li key={item} className="flex items-center gap-2 text-sm text-foreground">
            <Check aria-hidden="true" className="size-4 shrink-0 text-success" />
            {item}
          </li>
        ))}
      </ul>
      {canManage ? (
        <Button type="button" size="lg" onClick={onConnect}>
          <Plus aria-hidden="true" />
          Conectar Facebook e Instagram
        </Button>
      ) : (
        <p className="text-sm text-muted-foreground">Peça a um administrador da sua empresa para conectar.</p>
      )}
    </div>
  </section>
);

export const MetaListSkeleton = ({ label = 'Carregando contas conectadas' }: { label?: string }) => (
  <div aria-busy="true" aria-label={label} className="space-y-3">
    {[0, 1].map((index) => (
      <div key={index} className="rounded-xl border border-border bg-surface p-5 shadow-xs">
        <div className="flex items-center gap-3">
          <Skeleton className="size-10 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3 w-32" />
          </div>
          <Skeleton className="h-5 w-24 rounded-full" />
        </div>
        <div className="mt-4 space-y-2 border-t border-border pt-4">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      </div>
    ))}
  </div>
);

import { CheckCircle2, CircleHelp, XCircle } from 'lucide-react';

import { cn } from '@/lib/utils.js';

const STATUS = {
  ok: { icon: CheckCircle2, className: 'text-success-soft-foreground', label: 'ok' },
  fail: { icon: XCircle, className: 'text-danger-soft-foreground', label: 'pendente' },
  unknown: { icon: CircleHelp, className: 'text-muted-foreground', label: 'conferido no envio' },
};

/**
 * Lista de conferência da primeira mensagem, atualizada enquanto o atendente escreve.
 * `aria-live` anuncia as mudanças sem roubar o foco do campo de texto.
 */
const FirstMessageChecklist = ({ items = [], id = undefined, className = undefined }) => (
  <ul id={id} aria-live="polite" aria-label="Conferência da primeira mensagem" className={cn('space-y-1.5', className)}>
    {items.map((item) => {
      const status = item.ok === true ? STATUS.ok : item.ok === false ? STATUS.fail : STATUS.unknown;
      const Icon = status.icon;
      return (
        <li key={item.id} className="flex items-start gap-2 text-xs" data-state={item.ok === true ? 'ok' : item.ok === false ? 'fail' : 'unknown'}>
          <Icon className={cn('mt-px size-4 shrink-0', status.className)} aria-hidden="true" />
          <span className="min-w-0">
            <span className="font-medium text-foreground">{item.label}</span>
            <span className="sr-only">: {status.label}.</span>
            {item.hint ? <span className="block text-muted-foreground">{item.hint}</span> : null}
          </span>
        </li>
      );
    })}
  </ul>
);

export default FirstMessageChecklist;

import { AlarmClock, Clock3, Loader2, Lock, UserRound } from 'lucide-react';
import { cn } from '@/lib/utils.js';

const TONE_CLASSES = {
  success: 'text-success-soft-foreground',
  warning: 'font-medium text-warning-soft-foreground',
  danger: 'font-medium text-danger-soft-foreground',
};

const iconFor = (windowInfo) => {
  if (windowInfo.state === 'closed') return Lock;
  if (windowInfo.state === 'human_agent') return UserRound;
  return windowInfo.tone === 'success' ? Clock3 : AlarmClock;
};

/**
 * Janela de resposta do Messenger/Instagram na linha de baixo do composer:
 * "Janela aberta · responda até 14:32 (5h12)" — verde; âmbar com menos de 2 h; vermelho com menos de 30 min;
 * "Só respostas manuais até 05/12" na janela estendida. O estado é dito em texto (e ícone), não só pela cor; o leitor
 * de tela ouve o prazo (estável), não a contagem que muda a cada minuto.
 */
export const MetaWindowIndicator = ({ windowInfo, loading = false, className }) => {
  if (!windowInfo) {
    if (!loading) return null;
    return (
      <span className={cn('inline-flex items-center gap-1.5 text-xs text-muted-foreground', className)} role="status">
        <Loader2 className="size-3 animate-spin" aria-hidden />
        Verificando a janela de resposta…
      </span>
    );
  }

  const Icon = iconFor(windowInfo);
  return (
    <span
      role="status"
      data-testid="meta-window-indicator"
      data-state={windowInfo.state}
      data-tone={windowInfo.tone}
      title={windowInfo.description ?? undefined}
      className={cn('inline-flex min-w-0 items-center gap-1.5 text-xs', TONE_CLASSES[windowInfo.tone] ?? 'text-muted-foreground', className)}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="sr-only">{windowInfo.srLabel}</span>
      <span className="truncate" aria-hidden>
        {windowInfo.label}
        {windowInfo.countdown ? ` (${windowInfo.countdown})` : ''}
      </span>
    </span>
  );
};

export default MetaWindowIndicator;

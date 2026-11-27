import { useMemo } from 'react';

import { cn } from '@/lib/utils.js';

import { deriveNumberHealth } from '../lib/numberHealth.js';

export const HEALTH_TONE_CLASSES = Object.freeze({
  success: 'bg-success-soft text-success-soft-foreground',
  warning: 'bg-warning-soft text-warning-soft-foreground',
  danger: 'bg-danger-soft text-danger-soft-foreground',
  info: 'bg-info-soft text-info-soft-foreground',
  neutral: 'bg-surface-sunken text-muted-foreground',
});

const DOT_CLASSES = Object.freeze({
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
  neutral: 'bg-subtle-foreground',
});

/**
 * Resumo da "Saúde do número" para a lista: estado + primeiros contatos de hoje.
 * `entry` = `{ status, data }` de useInstancesHealth.
 * @param {{ entry?: { status: string, data: any } | null, className?: string }} props
 */
const NumberHealthIndicator = ({ entry = null, className = undefined }) => {
  const health = useMemo(() => (entry?.status === 'ready' ? deriveNumberHealth(entry.data) : null), [entry]);

  if (!entry || entry.status === 'loading') {
    return <span className={cn('text-xs text-subtle-foreground', className)}>Carregando…</span>;
  }
  if (!health) {
    return <span className={cn('text-xs text-subtle-foreground', className)}>Indisponível</span>;
  }

  const used = entry.data?.firstContactsToday;
  const limit = entry.data?.dailyLimit;
  // Com o início de conversas desligado não há uso de primeiros contatos para mostrar (`usage: null`).
  const hasUsage = Boolean(health.usage) && typeof used === 'number' && typeof limit === 'number';

  return (
    <span className={cn('inline-flex flex-wrap items-center gap-x-2 gap-y-1', className)}>
      <span
        className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium', HEALTH_TONE_CLASSES[health.tone])}
        title={[health.title, health.description, health.until].filter(Boolean).join(' · ') || undefined}
      >
        <span aria-hidden="true" className={cn('size-1.5 rounded-full', DOT_CLASSES[health.tone])} />
        {health.label}
      </span>
      {hasUsage ? (
        <span className="text-xs tabular-nums text-muted-foreground">
          <span aria-hidden="true">
            {used}/{limit} hoje
          </span>
          <span className="sr-only">{health.usage}</span>
        </span>
      ) : null}
    </span>
  );
};

export default NumberHealthIndicator;

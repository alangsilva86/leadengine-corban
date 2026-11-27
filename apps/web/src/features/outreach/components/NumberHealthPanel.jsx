import { useMemo } from 'react';
import { HeartPulse } from 'lucide-react';

import { cn } from '@/lib/utils.js';
import { formatMoment } from '@/lib/outreach-errors.js';

import { capStatusLabel, deriveNumberHealth, formatRate } from '../lib/numberHealth.js';
import { HEALTH_TONE_CLASSES } from './NumberHealthIndicator.jsx';

const Row = ({ label, children = null, hint = null }) => (
  <div className="flex items-baseline justify-between gap-4 py-2.5">
    <dt className="text-sm text-muted-foreground">{label}</dt>
    <dd className="text-right text-sm font-medium text-foreground">
      {children}
      {hint ? <span className="block text-xs font-normal text-muted-foreground">{hint}</span> : null}
    </dd>
  </div>
);

/**
 * "Saúde do número" completa (painel de detalhes do número em /channels).
 * @param {{ entry?: { status: string, data: any } | null }} props
 */
const NumberHealthPanel = ({ entry = null }) => {
  const data = entry?.status === 'ready' ? entry.data : null;
  const health = useMemo(() => (data ? deriveNumberHealth(data) : null), [data]);

  return (
    <section aria-labelledby="number-health-title" className="space-y-3 rounded-lg border border-border p-4">
      <h3 id="number-health-title" className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <HeartPulse className="size-4 text-muted-foreground" aria-hidden="true" />
        Saúde do número
      </h3>

      {!entry || entry.status === 'loading' ? <p className="text-sm text-muted-foreground">Carregando…</p> : null}
      {entry?.status === 'error' ? (
        <p className="text-sm text-muted-foreground">Não foi possível carregar agora. Tente atualizar a lista.</p>
      ) : null}

      {health && data ? (
        <>
          <div className={cn('space-y-0.5 rounded-md px-3 py-2', HEALTH_TONE_CLASSES[health.tone])} role="status">
            <p className="text-sm font-medium">{health.title ?? health.label}</p>
            {health.description ? <p className="text-xs">{health.description}</p> : null}
            {health.until ? <p className="text-xs font-medium">{health.until}</p> : null}
          </div>
          <dl className="divide-y divide-border">
            <Row
              label="Primeiros contatos hoje"
              hint={data.nextAllowedAt ? `Próximo liberado: ${formatMoment(data.nextAllowedAt)}` : null}
            >
              {typeof data.firstContactsToday === 'number' && typeof data.dailyLimit === 'number'
                ? `${data.firstContactsToday} de ${data.dailyLimit}`
                : '—'}
            </Row>
            <Row
              label="Limite de novas conversas do WhatsApp"
              hint={
                data.quota && typeof data.quota.total === 'number'
                  ? `${data.quota.used ?? 0} de ${data.quota.total} no ciclo${
                      data.quota.cycleEndsAt ? ` (renova ${formatMoment(data.quota.cycleEndsAt)})` : ''
                    }`
                  : null
              }
            >
              {capStatusLabel(data.capStatus)}
            </Row>
            <Row label="Taxa de resposta (7 dias)" hint={formatRate(data.replyRate7d) ? null : 'Aparece depois de 20 primeiros contatos.'}>
              {formatRate(data.replyRate7d) ?? '—'}
            </Row>
          </dl>
        </>
      ) : null}
    </section>
  );
};

export default NumberHealthPanel;

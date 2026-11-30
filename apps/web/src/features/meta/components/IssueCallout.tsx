import type { ReactNode } from 'react';
import { AlertTriangle, ExternalLink, XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { cn } from '@/lib/utils.js';

import type { ResolvedMetaProblem } from '../lib/errors';
import TechnicalDetails from './TechnicalDetails';

type IssueCalloutProps = {
  problem: Pick<ResolvedMetaProblem, 'title' | 'action' | 'helpUrl' | 'technical'>;
  tone?: 'warning' | 'danger';
  /** Texto do link de ajuda (abre a Meta numa aba nova). */
  helpLabel?: string;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** `alert` para erros que acabaram de acontecer; `none` para problemas já conhecidos numa lista. */
  live?: 'alert' | 'none';
};

/** Problema com causa + o que fazer, sempre. Código cru só em "Detalhes técnicos". */
export const IssueCallout = ({
  problem,
  tone = 'warning',
  helpLabel = 'Abrir na Meta',
  actions,
  children,
  className,
  live = 'alert',
}: IssueCalloutProps) => {
  const Icon = tone === 'danger' ? XCircle : AlertTriangle;
  return (
    <div
      role={live === 'alert' ? 'alert' : undefined}
      className={cn(
        'space-y-2 rounded-lg px-4 py-3 text-sm',
        tone === 'danger' ? 'bg-danger-soft text-danger-soft-foreground' : 'bg-warning-soft text-warning-soft-foreground',
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">{problem.title}</p>
          <p className="text-foreground/80">{problem.action}</p>
          {children}
        </div>
      </div>
      {problem.helpUrl || actions ? (
        <div className="flex flex-wrap items-center gap-2 pl-6.5">
          {problem.helpUrl ? (
            <Button asChild size="sm" variant="outline">
              <a href={problem.helpUrl} target="_blank" rel="noreferrer noopener">
                {helpLabel}
                <ExternalLink aria-hidden="true" />
                <span className="sr-only">(abre em nova aba)</span>
              </a>
            </Button>
          ) : null}
          {actions}
        </div>
      ) : null}
      <TechnicalDetails text={problem.technical} className="pl-6.5" />
    </div>
  );
};

export default IssueCallout;

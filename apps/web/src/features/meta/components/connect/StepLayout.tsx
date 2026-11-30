import { useEffect, useRef, type ReactNode } from 'react';

import { SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../ui-kit';
import { cn } from '@/lib/utils.js';

export const STEP_LABELS = ['Antes de conectar', 'Login na Meta', 'Escolha as contas', 'Teste'] as const;

type StepLayoutProps = {
  /** 1 a 4; `null` esconde o indicador (ex.: reconexão). */
  stepNumber: number | null;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Chave do passo: ao mudar, o foco vai para o título (leitor de tela anuncia o novo passo). */
  stepKey: string;
};

/** Moldura de cada passo do assistente: indicador, título focável, conteúdo rolável e rodapé fixo. */
export const StepLayout = ({ stepNumber, title, description, children, footer, stepKey }: StepLayoutProps) => {
  const titleRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    // Espera a animação de abertura da folha montar o conteúdo.
    const timer = setTimeout(() => titleRef.current?.focus({ preventScroll: true }), 50);
    return () => clearTimeout(timer);
  }, [stepKey]);

  return (
    <div className="flex min-h-full flex-col">
      <SheetHeader className="gap-1.5 border-b border-border px-6 py-5 pr-12">
        {stepNumber ? (
          <div className="flex items-center gap-2" aria-label={`Passo ${stepNumber} de ${STEP_LABELS.length}: ${STEP_LABELS[stepNumber - 1]}`}>
            <ol aria-hidden="true" className="flex items-center gap-1">
              {STEP_LABELS.map((label, index) => (
                <li
                  key={label}
                  className={cn(
                    'h-1 w-6 rounded-full transition-colors',
                    index < stepNumber ? 'bg-primary' : 'bg-surface-sunken',
                  )}
                />
              ))}
            </ol>
            <span aria-hidden="true" className="text-xs font-medium text-muted-foreground">
              Passo {stepNumber} de {STEP_LABELS.length}
            </span>
          </div>
        ) : null}
        <SheetTitle ref={titleRef} tabIndex={-1} className="text-lg outline-none">
          {title}
        </SheetTitle>
        {description ? <SheetDescription>{description}</SheetDescription> : <SheetDescription className="sr-only">{title}</SheetDescription>}
      </SheetHeader>
      <div className="flex-1 space-y-6 px-6 py-5">{children}</div>
      {footer ? (
        <SheetFooter className="sticky bottom-0 flex-row flex-wrap justify-end gap-2 border-t border-border bg-background px-6 py-4">
          {footer}
        </SheetFooter>
      ) : null}
    </div>
  );
};

export default StepLayout;

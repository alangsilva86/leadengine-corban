import { useId } from 'react';
import { Link } from 'react-router-dom';

import { Label } from '@/components/ui/label.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { cn } from '@/lib/utils.js';

import type { QueueOption } from '../hooks/useQueues';
import NativeSelect from './NativeSelect';

export const NO_QUEUE = '';

type QueueSelectProps = {
  value: string | null;
  onChange: (queueId: string | null) => void;
  queues: QueueOption[] | undefined;
  loading?: boolean;
  disabled?: boolean;
  label?: string;
  /** Esconde o rótulo visual (mantém para leitor de tela). */
  hideLabel?: boolean;
  hint?: string;
  className?: string;
  id?: string;
};

/** Fila que recebe as conversas/leads. "Fila padrão" = regra geral da empresa. */
export const QueueSelect = ({
  value,
  onChange,
  queues,
  loading = false,
  disabled = false,
  label = 'Fila',
  hideLabel = false,
  hint,
  className,
  id,
}: QueueSelectProps) => {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  if (loading) return <Skeleton className={cn('h-9 w-full', className)} />;
  const items = queues ?? [];
  const missing = value && !items.some((queue) => queue.id === value);
  return (
    <div className={cn('space-y-1.5', className)}>
      <Label htmlFor={fieldId} className={hideLabel ? 'sr-only' : undefined}>
        {label}
      </Label>
      <NativeSelect
        id={fieldId}
        value={value ?? NO_QUEUE}
        onChange={(event) => onChange(event.target.value || null)}
        disabled={disabled}
        aria-describedby={hint ? `${fieldId}-hint` : undefined}
      >
        <option value={NO_QUEUE}>Fila padrão da empresa</option>
        {items.map((queue) => (
          <option key={queue.id} value={queue.id}>
            {queue.name}
          </option>
        ))}
        {missing ? <option value={value}>Fila removida</option> : null}
      </NativeSelect>
      {hint ? (
        <p id={`${fieldId}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {!disabled && items.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Nenhuma fila criada.{' '}
          <Link to="/settings/queues" className="text-primary underline-offset-4 hover:underline">
            Criar filas
          </Link>
        </p>
      ) : null}
    </div>
  );
};

export default QueueSelect;

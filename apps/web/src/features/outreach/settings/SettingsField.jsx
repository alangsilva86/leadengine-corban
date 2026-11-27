import { Label } from '@/components/ui/label.jsx';
import { cn } from '@/lib/utils.js';

/** ids de ajuda/erro para `aria-describedby`. */
export const describedBy = (id, { help = null, error = null } = {}) =>
  [help ? `${id}-help` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;

/** Rótulo + campo + ajuda + erro, com os ids ligados para leitores de tela. */
const SettingsField = ({ id, label, help = null, error = null, children = null, className = undefined }) => (
  <div className={cn('space-y-1.5', className)}>
    <Label htmlFor={id}>{label}</Label>
    {children}
    {help ? (
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        {help}
      </p>
    ) : null}
    {error ? (
      <p id={`${id}-error`} className="text-xs font-medium text-destructive">
        {error}
      </p>
    ) : null}
  </div>
);

export default SettingsField;

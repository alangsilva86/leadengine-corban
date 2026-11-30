import { Copy } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { useClipboard } from '@/hooks/use-clipboard.js';
import { cn } from '@/lib/utils.js';

/** "Detalhes técnicos" recolhido, com botão de copiar (para mandar ao suporte). Único lugar com código cru. */
export const TechnicalDetails = ({ text, className }: { text: string | null | undefined; className?: string }) => {
  const clipboard = useClipboard();
  if (!text) return null;
  return (
    <details className={cn('group text-xs text-muted-foreground', className)}>
      <summary className="cursor-pointer select-none rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        Detalhes técnicos
      </summary>
      <div className="mt-2 flex items-start gap-2 rounded-md bg-surface-sunken p-2">
        <code className="min-w-0 flex-1 break-words font-mono [overflow-wrap:anywhere]">{text}</code>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Copiar detalhes técnicos"
          onClick={() => clipboard.copy(text, { successMessage: 'Detalhes copiados.' })}
        >
          <Copy aria-hidden="true" />
        </Button>
      </div>
    </details>
  );
};

export default TechnicalDetails;

import { ShieldAlert } from 'lucide-react';

import { cn } from '@/lib/utils.js';

/**
 * Aviso de um bloqueio da Proteção do WhatsApp (ou de uma regra conferida antes do envio):
 * título, o porquê em uma frase e, quando houver, a linha de detalhe ("Próxima janela: seg 09:00").
 */
const PolicyNotice = ({ title = null, description = null, detail = null, children = null, role = 'alert', className = undefined }) => (
  <div
    role={role}
    className={cn('flex items-start gap-3 rounded-md bg-warning-soft px-3 py-2.5 text-sm text-warning-soft-foreground', className)}
  >
    <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <div className="min-w-0 flex-1 space-y-0.5">
      {title ? <p className="font-medium">{title}</p> : null}
      {description ? <p className="text-xs">{description}</p> : null}
      {detail ? <p className="text-xs font-medium">{detail}</p> : null}
      {children}
    </div>
  </div>
);

export default PolicyNotice;

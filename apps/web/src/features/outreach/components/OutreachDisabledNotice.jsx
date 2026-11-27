import { Link } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';

/**
 * Explica que iniciar conversas está desligado na empresa. Administradores recebem o atalho para
 * Configurações → Proteção do WhatsApp; os demais sabem a quem pedir.
 */
const OutreachDisabledNotice = ({ isAdmin = false, onNavigate = undefined }) => (
  <div className="space-y-3 rounded-lg border border-border bg-surface-sunken p-4" role="status">
    <div className="flex items-start gap-3">
      <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-muted-foreground">
        <ShieldCheck className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium text-foreground">Iniciar conversas está desativado</p>
        <p className="text-sm text-muted-foreground">
          Hoje só dá para responder quem escreveu nas últimas 24 h. Iniciar conversas exige os dados da empresa, horário de
          contato e o registro de consentimento de cada pessoa.
        </p>
        {!isAdmin ? (
          <p className="text-sm text-muted-foreground">Peça a um administrador para ativar em Configurações.</p>
        ) : null}
      </div>
    </div>
    {isAdmin ? (
      <Button asChild variant="outline" size="sm" className="w-full sm:w-auto">
        <Link to="/settings/outreach" onClick={onNavigate}>
          Abrir Proteção do WhatsApp
        </Link>
      </Button>
    ) : null}
  </div>
);

export default OutreachDisabledNotice;

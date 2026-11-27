import { AlertTriangle } from 'lucide-react';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Checkbox } from '@/components/ui/checkbox.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Switch } from '@/components/ui/switch.jsx';

/** Riscos que continuam mesmo com todas as proteções ligadas. */
export const ResidualRiskNotice = () => (
  <div className="space-y-2 rounded-md border border-warning-soft-border bg-warning-soft p-3 text-sm text-warning-soft-foreground" role="note">
    <p className="flex items-center gap-2 font-medium">
      <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
      Riscos que continuam mesmo com a proteção
    </p>
    <ul className="list-disc space-y-1 pl-5 text-xs">
      <li>
        A conexão com o WhatsApp é feita por um cliente não oficial. O WhatsApp pode restringir ou banir o número a qualquer
        momento, mesmo seguindo todas as regras daqui.
      </li>
      <li>
        A Política Comercial do WhatsApp Business lista “Créditos consignados” entre os produtos proibidos. Ofertar
        consignado por aqui pode levar à perda do número.
      </li>
      <li>Recomendamos revisão jurídica (LGPD, IN INSS 138 e regras do banco parceiro) antes de ativar.</li>
    </ul>
  </div>
);

/**
 * Liga/desliga o início de conversas. Ligar exige a identificação da empresa e a ciência dos riscos.
 */
const OutreachToggleCard = ({
  enabled = false,
  savedEnabled = false,
  identityReady = false,
  riskAcknowledged = false,
  disabled = false,
  onEnabledChange = undefined,
  onRiskAcknowledgedChange = undefined,
}) => {
  const enabling = enabled && !savedEnabled;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Iniciar conversas</CardTitle>
        <CardDescription>
          Desligado, a equipe só responde quem escreveu nas últimas 24 h. Ligado, permite o primeiro contato com quem
          autorizou, dentro de horários e limites que reduzem denúncias e bloqueios.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="outreach-enabled">Permitir iniciar conversas</Label>
            <p id="outreach-enabled-help" className="text-xs text-muted-foreground">
              {identityReady || enabled
                ? 'Pedidos de saída (SAIR) e listas de não contato valem sempre, ligado ou desligado.'
                : 'Para ativar, preencha nome da empresa, CNPJ e banco parceiro em “Identificação”.'}
            </p>
          </div>
          <Switch
            id="outreach-enabled"
            checked={enabled}
            onCheckedChange={(value) => onEnabledChange?.(value === true)}
            disabled={disabled || (!enabled && !identityReady)}
            aria-describedby="outreach-enabled-help"
          />
        </div>

        <ResidualRiskNotice />

        {enabling ? (
          <div className="flex items-start gap-2">
            <Checkbox
              id="outreach-risk-ack"
              checked={riskAcknowledged}
              onCheckedChange={(value) => onRiskAcknowledgedChange?.(value === true)}
              disabled={disabled}
            />
            <Label htmlFor="outreach-risk-ack" className="text-sm leading-snug font-normal">
              Li os riscos acima e a empresa assume a decisão de ativar.
            </Label>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
};

export default OutreachToggleCard;

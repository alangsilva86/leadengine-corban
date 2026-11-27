import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Textarea } from '@/components/ui/textarea.jsx';

import SettingsField, { describedBy } from './SettingsField.jsx';
import TemplateEditor from './TemplateEditor.jsx';

/** Texto da primeira mensagem e a confirmação enviada a quem pede para sair. */
const MessagesCard = ({
  firstMessageTemplate,
  optOutConfirmation,
  identity,
  errors = {},
  disabled = false,
  onTemplateChange = undefined,
  onOptOutConfirmationChange = undefined,
}) => {
  const optOutError = errors.optOutConfirmation ?? null;
  const optOutHelp = 'Enviada uma única vez, logo depois que o contato pede para sair (SAIR, PARE, “não quero”…).';
  return (
    <Card>
      <CardHeader>
        <CardTitle>Mensagens</CardTitle>
        <CardDescription>
          A primeira mensagem precisa dizer quem é a empresa, por que está entrando em contato e como parar de receber.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <TemplateEditor
          value={firstMessageTemplate}
          identity={identity}
          error={errors.firstMessageTemplate ?? null}
          disabled={disabled}
          onChange={onTemplateChange}
        />
        <SettingsField id="outreach-opt-out-confirmation" label="Confirmação de saída" help={optOutHelp} error={optOutError}>
          <Textarea
            id="outreach-opt-out-confirmation"
            rows={2}
            value={optOutConfirmation}
            disabled={disabled}
            onChange={(event) => onOptOutConfirmationChange?.(event.target.value)}
            aria-invalid={Boolean(optOutError)}
            aria-describedby={describedBy('outreach-opt-out-confirmation', { help: optOutHelp, error: optOutError })}
          />
        </SettingsField>
      </CardContent>
    </Card>
  );
};

export default MessagesCard;

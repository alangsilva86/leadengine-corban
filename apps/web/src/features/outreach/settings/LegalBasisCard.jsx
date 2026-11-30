import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Switch } from '@/components/ui/switch.jsx';

import { LEGAL_OPINION_REFERENCE_MAX } from '../lib/settingsForm.js';
import SettingsField, { describedBy } from './SettingsField.jsx';

const pad = (value) => String(value).padStart(2, '0');

/** "24/11/2026 às 14:05" no horário do navegador (ou `null` sem data válida). */
export const formatChangedAt = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} às ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** Quem ligou/desligou e quando, como a API gravou. */
export const describeLegitimateInterestAudit = (value) => {
  const audit = value ?? {};
  const enabledAt = formatChangedAt(audit.enabledAt);
  const disabledAt = formatChangedAt(audit.disabledAt);
  const who = (name) => name ?? 'um administrador';
  if (audit.savedEnabled && enabledAt) return `Ligada por ${who(audit.enabledByName)} em ${enabledAt}.`;
  if (!audit.savedEnabled && disabledAt) return `Desligada por ${who(audit.disabledByName)} em ${disabledAt}.`;
  return 'Ainda não foi ligada nesta empresa.';
};

/**
 * Base legal da abordagem: liga o primeiro contato por legítimo interesse dos leads que chegam do Margens, com a
 * referência do parecer jurídico da empresa. Só administradores veem esta aba (a API também só aceita ADMIN).
 */
const LegalBasisCard = ({ legitimateInterest, savedEnabled = false, errors = {}, disabled = false, onChange = undefined }) => {
  const value = legitimateInterest ?? {};
  const referenceId = 'outreach-legal-basis-reference';
  const referenceError = errors['legalBasis.legitimateInterest.reference'] ?? null;
  const referenceHelp = `Número, data ou outro identificador do parecer jurídico que validou a abordagem (até ${LEGAL_OPINION_REFERENCE_MAX} caracteres).`;
  const audit = describeLegitimateInterestAudit({ ...value, savedEnabled });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Base legal da abordagem</CardTitle>
        <CardDescription>
          Ligada, os leads encaminhados pelo Margens podem receber o primeiro contato sem aceite registrado, com base no
          legítimo interesse validado pelo parecer jurídico da empresa. Todas as outras regras continuam: lista de não
          contato e pedidos de saída, regra do INSS (exige autorização dada diretamente à empresa), horário, frequência,
          limites diários, pausas do número e a primeira mensagem com a identificação da empresa e o SAIR.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="outreach-legitimate-interest">Abordar leads do Margens por legítimo interesse</Label>
            <p id="outreach-legitimate-interest-help" className="text-xs text-muted-foreground">
              {audit}
            </p>
          </div>
          <Switch
            id="outreach-legitimate-interest"
            checked={value.enabled === true}
            onCheckedChange={(checked) => onChange?.({ enabled: checked === true })}
            disabled={disabled}
            aria-describedby="outreach-legitimate-interest-help"
          />
        </div>

        <SettingsField id={referenceId} label="Referência do parecer jurídico" help={referenceHelp} error={referenceError}>
          <Input
            id={referenceId}
            value={value.reference ?? ''}
            onChange={(event) => onChange?.({ reference: event.target.value })}
            disabled={disabled}
            maxLength={LEGAL_OPINION_REFERENCE_MAX}
            autoComplete="off"
            placeholder="Ex.: Parecer jurídico nº 00/2026, de 00/00/2026"
            aria-invalid={Boolean(referenceError)}
            aria-describedby={describedBy(referenceId, { help: referenceHelp, error: referenceError })}
          />
        </SettingsField>
      </CardContent>
    </Card>
  );
};

export default LegalBasisCard;

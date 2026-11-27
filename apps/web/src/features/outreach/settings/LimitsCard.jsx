import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Input } from '@/components/ui/input.jsx';

import { LIMIT_FIELDS } from '../lib/settingsForm.js';
import SettingsField, { describedBy } from './SettingsField.jsx';

/** Limites mais rígidos que o padrão (deixe em branco para usar o padrão). */
const LimitsCard = ({ limits, errors = {}, disabled = false, onChange = undefined }) => (
  <Card>
    <CardHeader>
      <CardTitle>Limites</CardTitle>
      <CardDescription>
        Os padrões já protegem o número. Aqui você só consegue deixá-los mais rígidos; deixe em branco para usar o padrão.
      </CardDescription>
    </CardHeader>
    <CardContent className="grid gap-4 md:grid-cols-2">
      {LIMIT_FIELDS.map((field) => {
        const id = `outreach-limit-${field.key}`;
        const error = errors[`limits.${field.key}`] ?? null;
        return (
          <SettingsField key={field.key} id={id} label={field.label} help={field.help} error={error}>
            <div className="flex items-center gap-2">
              <Input
                id={id}
                type="number"
                inputMode="numeric"
                min={field.min}
                max={field.max}
                step={1}
                placeholder={String(field.defaultValue)}
                value={limits[field.key] ?? ''}
                disabled={disabled}
                onChange={(event) => onChange?.(field.key, event.target.value)}
                aria-invalid={Boolean(error)}
                aria-describedby={describedBy(id, { help: field.help, error })}
                className="w-28"
              />
              <span className="text-sm text-muted-foreground">{field.unit}</span>
            </div>
          </SettingsField>
        );
      })}
    </CardContent>
  </Card>
);

export default LimitsCard;

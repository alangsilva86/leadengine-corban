import { useState } from 'react';
import { Plus, X } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Checkbox } from '@/components/ui/checkbox.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.jsx';

import { formatDateBR, parseDateInput, toDateInputValue } from '../lib/consent.js';
import { BRAZIL_TIMEZONES, DEFAULT_CONTACT_HOURS } from '../lib/settingsForm.js';
import SettingsField from './SettingsField.jsx';

const TimeRange = ({ id, label, value, bounds, error = null, disabled = false, onChange = undefined }) => {
  const help = `Entre ${bounds[0]} e ${bounds[1]}.`;
  return (
    <fieldset className="space-y-1.5" aria-describedby={error ? `${id}-error` : `${id}-help`}>
      <legend className="text-sm font-medium text-foreground">{label}</legend>
      <div className="flex items-center gap-2">
        <Label htmlFor={`${id}-start`} className="sr-only">
          {label}: início
        </Label>
        <Input
          id={`${id}-start`}
          type="time"
          value={value[0]}
          min={bounds[0]}
          max={bounds[1]}
          disabled={disabled}
          onChange={(event) => onChange?.([event.target.value, value[1]])}
          aria-invalid={Boolean(error)}
          className="w-28"
        />
        <span className="text-sm text-muted-foreground" aria-hidden="true">
          às
        </span>
        <Label htmlFor={`${id}-end`} className="sr-only">
          {label}: fim
        </Label>
        <Input
          id={`${id}-end`}
          type="time"
          value={value[1]}
          min={bounds[0]}
          max={bounds[1]}
          disabled={disabled}
          onChange={(event) => onChange?.([value[0], event.target.value])}
          aria-invalid={Boolean(error)}
          className="w-28"
        />
      </div>
      {error ? (
        <p id={`${id}-error`} className="text-xs font-medium text-destructive">
          {error}
        </p>
      ) : (
        <p id={`${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </p>
      )}
    </fieldset>
  );
};

/** Quando os primeiros contatos podem sair. Só dá para apertar a janela padrão, nunca ampliar. */
const ContactHoursCard = ({
  timezone,
  contactHours,
  extraClosedDates = [],
  errors = {},
  disabled = false,
  onTimezoneChange = undefined,
  onContactHoursChange = undefined,
  onExtraClosedDatesChange = undefined,
}) => {
  const [newDate, setNewDate] = useState('');
  const today = toDateInputValue(new Date());
  const canAddDate = Boolean(parseDateInput(newDate)) && !extraClosedDates.includes(newDate);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Horário de contato</CardTitle>
        <CardDescription>
          Mensagens que iniciam conversa só saem nesses horários. Respostas a quem escreveu continuam liberadas a qualquer
          hora.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <SettingsField id="outreach-timezone" label="Fuso horário">
          <Select value={timezone} onValueChange={(value) => onTimezoneChange?.(value)} disabled={disabled}>
            <SelectTrigger id="outreach-timezone" className="w-full sm:w-96">
              <SelectValue placeholder="Escolha o fuso" />
            </SelectTrigger>
            <SelectContent>
              {BRAZIL_TIMEZONES.map((zone) => (
                <SelectItem key={zone.value} value={zone.value}>
                  {zone.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsField>

        <div className="grid gap-5 sm:grid-cols-2">
          <TimeRange
            id="outreach-hours-weekdays"
            label="Segunda a sexta"
            value={contactHours.weekdays}
            bounds={DEFAULT_CONTACT_HOURS.weekdays}
            error={errors['contactHours.weekdays'] ?? null}
            disabled={disabled}
            onChange={(range) => onContactHoursChange?.({ ...contactHours, weekdays: range })}
          />
          <div className="space-y-2">
            {contactHours.saturday ? (
              <TimeRange
                id="outreach-hours-saturday"
                label="Sábado"
                value={contactHours.saturday}
                bounds={DEFAULT_CONTACT_HOURS.saturday}
                error={errors['contactHours.saturday'] ?? null}
                disabled={disabled}
                onChange={(range) => onContactHoursChange?.({ ...contactHours, saturday: range })}
              />
            ) : (
              <p className="text-sm font-medium text-foreground">Sábado</p>
            )}
            <div className="flex items-center gap-2">
              <Checkbox
                id="outreach-saturday-closed"
                checked={!contactHours.saturday}
                disabled={disabled}
                onCheckedChange={(checked) =>
                  onContactHoursChange?.({
                    ...contactHours,
                    saturday: checked === true ? null : [...DEFAULT_CONTACT_HOURS.saturday],
                  })
                }
              />
              <Label htmlFor="outreach-saturday-closed" className="text-sm font-normal">
                Não iniciar conversas aos sábados
              </Label>
            </div>
          </div>
        </div>

        <p className="text-xs text-muted-foreground">
          Domingos e feriados nacionais ficam sempre fechados, inclusive Carnaval, Sexta-feira Santa e Corpus Christi.
        </p>

        <div className="space-y-2">
          <Label htmlFor="outreach-closed-date">Outros dias fechados</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="outreach-closed-date"
              type="date"
              min={today}
              value={newDate}
              disabled={disabled}
              onChange={(event) => setNewDate(event.target.value)}
              className="w-44"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || !canAddDate}
              onClick={() => {
                onExtraClosedDatesChange?.([...extraClosedDates, newDate].sort());
                setNewDate('');
              }}
            >
              <Plus aria-hidden="true" />
              Adicionar dia
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Ex.: feriados da sua cidade ou do seu estado.</p>
          {extraClosedDates.length > 0 ? (
            <ul className="flex flex-wrap gap-2" aria-label="Dias fechados adicionados">
              {extraClosedDates.map((date) => {
                const label = formatDateBR(parseDateInput(date)) || date;
                return (
                  <li key={date} className="inline-flex items-center gap-1 rounded-full bg-surface-sunken py-0.5 pl-3 pr-1 text-xs text-foreground">
                    {label}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Remover ${label}`}
                      disabled={disabled}
                      onClick={() => onExtraClosedDatesChange?.(extraClosedDates.filter((item) => item !== date))}
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
};

export default ContactHoursCard;

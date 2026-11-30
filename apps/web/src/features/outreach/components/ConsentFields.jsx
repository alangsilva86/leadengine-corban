import { useFormContext } from 'react-hook-form';

import { Button } from '@/components/ui/button.jsx';
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form.jsx';
import { Input } from '@/components/ui/input.jsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.jsx';
import { Textarea } from '@/components/ui/textarea.jsx';

import { CONSENT_SOURCE_TYPES, formatDateBR, legalBasisLabel, toDateInputValue } from '../lib/consent.js';

const sourceTypeLabel = (value) => CONSENT_SOURCE_TYPES.find((item) => item.value === value)?.label ?? value ?? '—';

/** Lead do Margens abordado por legítimo interesse (a empresa ligou essa base legal). */
const LegitimateInterestSummary = ({ record, onRegisterNew = undefined, disabled = false }) => {
  const readAt = record?.collectedAt ? formatDateBR(new Date(record.collectedAt)) : null;
  return (
    <div className="space-y-2 rounded-md border border-border bg-surface-sunken p-3 text-sm" role="status">
      <p className="font-medium text-foreground">{legalBasisLabel('LEGITIMATE_INTEREST')}</p>
      <p className="text-xs text-muted-foreground">
        Lead encaminhado pelo Margens{readAt ? ` (margem lida em ${readAt})` : ''}. A empresa liberou o primeiro contato por
        legítimo interesse, com base no parecer jurídico: não é preciso registrar aceite. As demais regras continuam valendo.
      </p>
      {onRegisterNew ? (
        <Button type="button" variant="link" size="sm" onClick={onRegisterNew} disabled={disabled}>
          Registrar a autorização do contato
        </Button>
      ) : null}
    </div>
  );
};

/** Resumo do consentimento já registrado para o contato. */
const ExistingConsentSummary = ({ record, onRegisterNew = undefined, disabled = false }) => {
  if (record?.legalBasis === 'LEGITIMATE_INTEREST') {
    return <LegitimateInterestSummary record={record} onRegisterNew={onRegisterNew} disabled={disabled} />;
  }
  const collected = record?.collectedAt ? formatDateBR(new Date(record.collectedAt)) : null;
  return (
    <div className="space-y-2 rounded-md border border-border bg-surface-sunken p-3 text-sm" role="status">
      <p className="font-medium text-foreground">Consentimento já registrado</p>
      <p className="text-xs text-muted-foreground">
        {collected ? `Autorizado em ${collected}` : 'Autorização registrada'} · Origem: {sourceTypeLabel(record?.sourceType)}
        {record?.source ? ` · ${record.source}` : ''}
      </p>
      {onRegisterNew ? (
        <Button type="button" variant="link" size="sm" onClick={onRegisterNew} disabled={disabled}>
          Registrar uma nova autorização
        </Button>
      ) : null}
    </div>
  );
};

/**
 * Registro de consentimento (LGPD) exigido antes do primeiro contato.
 * A base legal é fixa em "Consentimento"; o restante descreve como e quando a pessoa autorizou.
 */
const ConsentFields = ({ disabled = false, existingConsent = null, useExisting = false, onUseExistingChange = undefined }) => {
  const form = useFormContext();
  const today = toDateInputValue(new Date());

  if (existingConsent && useExisting) {
    return (
      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-foreground">
          {existingConsent.legalBasis === 'LEGITIMATE_INTEREST' ? 'Base legal (LGPD)' : 'Consentimento (LGPD)'}
        </legend>
        <ExistingConsentSummary
          record={existingConsent}
          disabled={disabled}
          onRegisterNew={onUseExistingChange ? () => onUseExistingChange(false) : undefined}
        />
      </fieldset>
    );
  }

  return (
    <fieldset className="space-y-4">
      <legend className="text-sm font-semibold text-foreground">Consentimento (LGPD)</legend>
      <p className="-mt-2 text-xs text-muted-foreground">
        Registre como a pessoa autorizou o contato. Fica guardado como prova caso ela pergunte ou reclame.
      </p>

      <div className="flex flex-wrap items-baseline justify-between gap-2 rounded-md bg-surface-sunken px-3 py-2 text-sm">
        <span className="text-muted-foreground">Base legal</span>
        <span className="font-medium text-foreground">Consentimento</span>
      </div>

      <FormField
        control={form.control}
        name="consent.sourceType"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Origem do contato</FormLabel>
            <FormControl>
              <RadioGroup
                value={field.value}
                onValueChange={field.onChange}
                disabled={disabled}
                className="grid gap-2 sm:grid-cols-2"
                aria-label="Origem do contato"
              >
                {CONSENT_SOURCE_TYPES.map((option) => {
                  const optionId = `consent-source-type-${option.value.toLowerCase()}`;
                  return (
                    <label
                      key={option.value}
                      htmlFor={optionId}
                      className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-3 text-sm has-[[data-state=checked]]:border-primary"
                    >
                      <RadioGroupItem id={optionId} value={option.value} className="mt-0.5" />
                      <span className="space-y-0.5">
                        <span className="block font-medium text-foreground">{option.label}</span>
                        <span className="block text-xs text-muted-foreground">{option.hint}</span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="consent.source"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Onde o contato foi obtido</FormLabel>
            <FormControl>
              <Input placeholder="Ex.: formulário de simulação no site" disabled={disabled} autoComplete="off" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="consent.collectedAt"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Data da autorização</FormLabel>
            <FormControl>
              <Input type="date" max={today} disabled={disabled} {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="consent.consentText"
        render={({ field }) => (
          <FormItem>
            <FormLabel>O que a pessoa autorizou</FormLabel>
            <FormControl>
              <Textarea
                rows={2}
                placeholder="Ex.: Aceito receber contato pelo WhatsApp sobre crédito consignado."
                disabled={disabled}
                {...field}
              />
            </FormControl>
            <FormDescription>Use as palavras do formulário ou da conversa em que a pessoa aceitou.</FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="consent.evidenceUrl"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Link da prova (opcional)</FormLabel>
            <FormControl>
              <Input type="url" inputMode="url" placeholder="https://" disabled={disabled} autoComplete="off" {...field} />
            </FormControl>
            <FormDescription>Gravação, print ou registro do formulário guardado no seu sistema.</FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />

      {existingConsent && onUseExistingChange ? (
        <Button type="button" variant="link" size="sm" onClick={() => onUseExistingChange(true)} disabled={disabled}>
          {existingConsent.legalBasis === 'LEGITIMATE_INTEREST' ? 'Usar o legítimo interesse (lead do Margens)' : 'Usar a autorização já registrada'}
        </Button>
      ) : null}
    </fieldset>
  );
};

export default ConsentFields;

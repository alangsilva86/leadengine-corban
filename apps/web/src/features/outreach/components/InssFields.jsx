import { useFormContext } from 'react-hook-form';

import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form.jsx';
import { Input } from '@/components/ui/input.jsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.jsx';

import { toDateInputValue } from '../lib/consent.js';
import PolicyNotice from './PolicyNotice.jsx';

const OPTIONS = [
  { value: 'no', label: 'Não' },
  { value: 'yes', label: 'Sim' },
];

/**
 * Pergunta obrigatória do INSS (IN 138, art. 35): beneficiários só podem receber oferta 180 dias após a
 * concessão (DDB) e com autorização dada diretamente à empresa. `blockers` explica o que impede o envio.
 */
const InssFields = ({ disabled = false, blockers = [] }) => {
  const form = useFormContext();
  const isBeneficiary = form.watch('inss.isBeneficiary');
  const today = toDateInputValue(new Date());

  return (
    <fieldset className="space-y-4">
      <legend className="text-sm font-semibold text-foreground">INSS</legend>
      <FormField
        control={form.control}
        name="inss.isBeneficiary"
        render={({ field }) => (
          <FormItem>
            <FormLabel>É beneficiário do INSS?</FormLabel>
            <FormControl>
              <RadioGroup
                value={field.value}
                onValueChange={field.onChange}
                disabled={disabled}
                className="flex gap-4"
                aria-label="É beneficiário do INSS?"
              >
                {OPTIONS.map((option) => {
                  const optionId = `inss-beneficiary-${option.value}`;
                  return (
                    <label key={option.value} htmlFor={optionId} className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                      <RadioGroupItem id={optionId} value={option.value} />
                      {option.label}
                    </label>
                  );
                })}
              </RadioGroup>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      {isBeneficiary === 'yes' ? (
        <FormField
          control={form.control}
          name="inss.grantedAt"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Data de concessão do benefício (DDB)</FormLabel>
              <FormControl>
                <Input type="date" max={today} disabled={disabled} {...field} />
              </FormControl>
              <FormDescription className="text-xs">Está na carta de concessão ou no extrato do Meu INSS.</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
      ) : null}

      {blockers.length > 0 ? (
        <PolicyNotice role="status" title="Este contato ainda não pode receber a oferta">
          <ul className="list-disc space-y-0.5 pl-4 text-xs">
            {blockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        </PolicyNotice>
      ) : null}
    </fieldset>
  );
};

export default InssFields;

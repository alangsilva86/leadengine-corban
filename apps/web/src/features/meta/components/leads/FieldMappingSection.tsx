import { useId } from 'react';
import { Info } from 'lucide-react';

import { Skeleton } from '@/components/ui/skeleton.jsx';
import { TONE_SOFT_CLASSES } from '@/lib/tones';
import { cn } from '@/lib/utils.js';

import NativeSelect from '../NativeSelect';
import { formatSample } from '../../lib/forms';
import {
  CUSTOM_TARGET_OPTION,
  IGNORE_TARGET,
  TARGET_OPTIONS,
  applyTargetChoice,
  mappingBadge,
  selectValueFor,
  type MappingValidation,
} from '../../lib/mapping';
import type { FieldMapping, MetaLeadFormView } from '../../types';

type FieldMappingSectionProps = {
  questions: MetaLeadFormView['questions'];
  mapping: FieldMapping;
  sample: Record<string, string> | null;
  loadingSample: boolean;
  validation: MappingValidation;
  /** Mostrar as mensagens de validação (depois de tentar ligar/salvar). */
  showErrors: boolean;
  disabled: boolean;
  onChange: (mapping: FieldMapping) => void;
};

const contactOptions = TARGET_OPTIONS.filter((option) => option.group === 'contact');
const leadOptions = TARGET_OPTIONS.filter((option) => option.group === 'lead');

/** Campos: cada pergunta do formulário, uma resposta de exemplo e para onde ela vai no LeadEngine. */
export const FieldMappingSection = ({
  questions,
  mapping,
  sample,
  loadingSample,
  validation,
  showErrors,
  disabled,
  onChange,
}: FieldMappingSectionProps) => {
  const baseId = useId();
  const errorsId = `${baseId}-errors`;
  const hasErrors = showErrors && validation.messages.length > 0;

  return (
    <div className="space-y-4">
      {hasErrors ? (
        <div id={errorsId} role="alert" className="space-y-1 rounded-md bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground">
          {validation.messages.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </div>
      ) : null}

      {questions.length === 0 ? (
        <p className="text-sm text-muted-foreground">Este formulário não tem perguntas que possamos ler.</p>
      ) : (
        <ul aria-label="Perguntas do formulário" className="divide-y divide-border rounded-lg border border-border">
          {questions.map((question) => {
            const entry = mapping[question.key];
            const conflict = validation.conflictKeys.has(question.key);
            const badge = mappingBadge(entry, { conflict });
            const fieldId = `${baseId}-${question.key}`;
            const sampleText = formatSample(sample?.[question.key]);
            const target = entry?.target;
            const required =
              (validation.missingName || validation.missingPhone) && showErrors && (!target || target === IGNORE_TARGET);
            return (
              <li key={question.key} data-question={question.key} className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,15rem)] sm:items-center sm:gap-4">
                <div className="min-w-0 space-y-0.5">
                  <label htmlFor={fieldId} className="block text-sm font-medium text-foreground">
                    {question.label}
                  </label>
                  {loadingSample ? (
                    <Skeleton className="h-3 w-28" />
                  ) : sampleText ? (
                    <p className="truncate text-xs text-muted-foreground">
                      Ex.: <span className="font-mono">{sampleText}</span>
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <NativeSelect
                    id={fieldId}
                    value={selectValueFor(target)}
                    onChange={(event) => onChange(applyTargetChoice(mapping, question.key, event.target.value))}
                    disabled={disabled}
                    aria-invalid={conflict || required || undefined}
                    aria-describedby={hasErrors ? errorsId : undefined}
                  >
                    {!target ? <option value="">Escolha um destino</option> : null}
                    <optgroup label="Contato">
                      {contactOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="Lead">
                      {leadOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                      <option value={CUSTOM_TARGET_OPTION}>Campo do lead com o nome da pergunta</option>
                    </optgroup>
                    <optgroup label="Outros">
                      <option value={IGNORE_TARGET}>Só nas respostas do formulário</option>
                    </optgroup>
                  </NativeSelect>
                  {badge ? (
                    <span
                      data-badge={badge.label}
                      className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', TONE_SOFT_CLASSES[badge.tone])}
                    >
                      {badge.label}
                    </span>
                  ) : (
                    <span aria-hidden="true" className="w-[4.75rem] shrink-0" />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!loadingSample && !sample && questions.length > 0 ? (
        <p className="text-xs text-muted-foreground">Ainda não há resposta de exemplo. Envie um lead de teste para ver uma.</p>
      ) : null}

      <div className="space-y-1.5 rounded-lg bg-surface-sunken p-3 text-sm text-muted-foreground">
        <p className="flex items-start gap-2">
          <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            <strong className="font-medium text-foreground">Respostas do formulário:</strong> todas as respostas ficam guardadas
            no lead, inclusive as que não têm destino. Nada é descartado.
          </span>
        </p>
        <p className="pl-6">Nome e Telefone são obrigatórios para ligar o formulário. Alterações valem para os próximos leads.</p>
      </div>
    </div>
  );
};

export default FieldMappingSection;

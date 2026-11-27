import { useMemo, useRef } from 'react';
import { RotateCcw } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Textarea } from '@/components/ui/textarea.jsx';

import FirstMessageChecklist from '../components/FirstMessageChecklist.jsx';
import { checkTemplate, DEFAULT_FIRST_MESSAGE_TEMPLATE, renderTemplateSample, TEMPLATE_PLACEHOLDERS } from '../lib/settingsForm.js';

/**
 * Editor do modelo da primeira mensagem: campos {{…}} inseridos no cursor, prévia com exemplos e a
 * mesma conferência aplicada no envio.
 */
const TemplateEditor = ({ value, identity, error = null, disabled = false, onChange = undefined }) => {
  const textareaRef = useRef(null);
  const sample = useMemo(() => renderTemplateSample(value, identity), [identity, value]);
  const checklist = useMemo(() => checkTemplate(value, identity), [identity, value]);

  const insertPlaceholder = (key) => {
    const token = `{{${key}}}`;
    const element = textareaRef.current;
    const start = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}${token}${value.slice(end)}`;
    onChange?.(next);
    requestAnimationFrame?.(() => {
      element?.focus();
      element?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor="outreach-first-message-template">Modelo da primeira mensagem</Label>
        <Button
          type="button"
          variant="link"
          size="sm"
          disabled={disabled || value === DEFAULT_FIRST_MESSAGE_TEMPLATE}
          onClick={() => onChange?.(DEFAULT_FIRST_MESSAGE_TEMPLATE)}
        >
          <RotateCcw aria-hidden="true" />
          Restaurar padrão
        </Button>
      </div>
      <Textarea
        id="outreach-first-message-template"
        ref={textareaRef}
        rows={5}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange?.(event.target.value)}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? 'outreach-first-message-template-error' : 'outreach-first-message-template-help'}
      />
      <div className="space-y-1.5">
        <p id="outreach-first-message-template-help" className="text-xs text-muted-foreground">
          Toque para inserir um campo no ponto do cursor:
        </p>
        <div className="flex flex-wrap gap-1.5">
          {TEMPLATE_PLACEHOLDERS.map((placeholder) => (
            <Button
              key={placeholder.key}
              type="button"
              variant="secondary"
              size="xs"
              disabled={disabled}
              onClick={() => insertPlaceholder(placeholder.key)}
              aria-label={`Inserir campo ${placeholder.label}`}
              title={placeholder.label}
            >
              {`{{${placeholder.key}}}`}
            </Button>
          ))}
        </div>
      </div>
      {error ? (
        <p id="outreach-first-message-template-error" className="text-xs font-medium text-destructive">
          {error}
        </p>
      ) : null}

      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Prévia com exemplos</p>
          <p className="whitespace-pre-wrap rounded-lg bg-bubble-out px-3 py-2 text-sm text-foreground">{sample}</p>
        </div>
        <FirstMessageChecklist items={checklist.items} />
      </div>
    </div>
  );
};

export default TemplateEditor;

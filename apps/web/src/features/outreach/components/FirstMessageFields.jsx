import { useId } from 'react';
import { useFormContext } from 'react-hook-form';
import { Loader2, RotateCcw } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Textarea } from '@/components/ui/textarea.jsx';

import FirstMessageChecklist from './FirstMessageChecklist.jsx';

/**
 * Motivo do contato + primeira mensagem (pré-preenchida pelo modelo da empresa) + conferência ao vivo.
 */
const FirstMessageFields = ({
  disabled = false,
  checklist = null,
  templateStatus = 'idle',
  canRestoreTemplate = false,
  onRestoreTemplate = undefined,
  onMessageEdited = undefined,
}) => {
  const form = useFormContext();
  const checklistId = useId();

  return (
    <fieldset className="space-y-4">
      <legend className="text-sm font-semibold text-foreground">Primeira mensagem</legend>

      <FormField
        control={form.control}
        name="motivo"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Motivo do contato</FormLabel>
            <FormControl>
              <Input
                placeholder="Ex.: você pediu uma simulação de crédito no nosso site"
                disabled={disabled}
                autoComplete="off"
                {...field}
              />
            </FormControl>
            <FormDescription className="text-xs">Completa a frase “Estou falando com você porque…”.</FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="message"
        render={({ field }) => (
          <FormItem>
            <div className="flex items-center justify-between gap-2">
              <FormLabel>Mensagem inicial</FormLabel>
              {templateStatus === 'loading' ? (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" role="status">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  Montando a mensagem…
                </span>
              ) : canRestoreTemplate && onRestoreTemplate ? (
                <Button type="button" variant="link" size="sm" onClick={onRestoreTemplate} disabled={disabled}>
                  <RotateCcw aria-hidden="true" />
                  Voltar ao modelo
                </Button>
              ) : null}
            </div>
            <FormControl>
              <Textarea
                rows={5}
                placeholder="Olá! Aqui é…, da… Se não quiser receber nossas mensagens, responda SAIR."
                disabled={disabled}
                {...field}
                onChange={(event) => {
                  field.onChange(event);
                  onMessageEdited?.();
                }}
              />
            </FormControl>
            {templateStatus === 'error' ? (
              <FormDescription className="text-xs">
                Não conseguimos carregar o modelo da empresa. Escreva a mensagem seguindo a conferência abaixo.
              </FormDescription>
            ) : null}
            <FormMessage />
          </FormItem>
        )}
      />

      {checklist ? <FirstMessageChecklist id={checklistId} items={checklist.items} /> : null}
    </fieldset>
  );
};

export default FirstMessageFields;

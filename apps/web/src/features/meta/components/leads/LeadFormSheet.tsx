import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Loader2, X } from 'lucide-react';
import { toast } from 'sonner';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui-kit';
import { Button } from '@/components/ui/button.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { RadioGroup, RadioGroupItem } from '../ui-kit';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../ui-kit';
import { Switch } from '@/components/ui/switch.jsx';
import { useUsersQuery } from '@/features/users/hooks/useUsersApi';
import { TONE_SOFT_CLASSES } from '@/lib/tones';
import { cn } from '@/lib/utils.js';

import { IssueCallout } from '../IssueCallout';
import NativeSelect from '../NativeSelect';
import QueueSelect from '../QueueSelect';
import { useMappingSuggestion, useUpdateLeadForm } from '../../hooks/useLeadForms';
import useQueues from '../../hooks/useQueues';
import { issueToProblem, resolveMetaProblem, type ResolvedMetaProblem } from '../../lib/errors';
import { describeFormStatus } from '../../lib/forms';
import { mergeMapping, validateMapping } from '../../lib/mapping';
import type { FieldMapping, MetaLeadFormView, OwnerStrategy, UpdateLeadFormInput } from '../../types';
import FieldMappingSection from './FieldMappingSection';
import HistorySection from './HistorySection';
import TestLeadPanel from './TestLeadPanel';

type Draft = {
  fieldMapping: FieldMapping;
  queueId: string | null;
  ownerStrategy: OwnerStrategy;
  ownerId: string | null;
  tags: string[];
  recordConsent: boolean;
};

const draftFrom = (form: MetaLeadFormView, mapping: FieldMapping): Draft => ({
  fieldMapping: mapping,
  queueId: form.queueId,
  ownerStrategy: form.ownerStrategy ?? 'ROUND_ROBIN',
  ownerId: form.ownerId,
  tags: form.tags ?? [],
  recordConsent: Boolean(form.recordConsent),
});

const OWNER_OPTIONS: Array<{ value: OwnerStrategy; label: string; hint: string }> = [
  { value: 'ROUND_ROBIN', label: 'Rodízio entre a equipe da fila', hint: 'Cada lead novo vai para a próxima pessoa da fila.' },
  { value: 'FIXED', label: 'Pessoa fixa', hint: 'Todos os leads deste formulário vão para a mesma pessoa.' },
  { value: 'UNASSIGNED', label: 'Sem dono', hint: 'O lead fica na fila até alguém assumir.' },
];

const Section = ({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) => (
  <section aria-labelledby={id} className="space-y-3">
    <div className="space-y-0.5">
      <h3 id={id} className="text-base font-semibold text-foreground">
        {title}
      </h3>
      {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
    </div>
    {children}
  </section>
);

const TagsInput = ({ value, onChange, disabled }: { value: string[]; onChange: (tags: string[]) => void; disabled: boolean }) => {
  const id = useId();
  const [text, setText] = useState('');
  const add = () => {
    const parts = text
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    onChange(Array.from(new Set([...value, ...parts])));
    setText('');
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      add();
    } else if (event.key === 'Backspace' && !text && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Etiquetas</Label>
      <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border border-input px-2 py-1.5 focus-within:ring-[3px] focus-within:ring-ring/50">
        {value.map((tag) => (
          <span key={tag} className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-2 py-0.5 text-xs text-foreground">
            {tag}
            {!disabled ? (
              <button
                type="button"
                className="rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Remover etiqueta ${tag}`}
                onClick={() => onChange(value.filter((item) => item !== tag))}
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            ) : null}
          </span>
        ))}
        <input
          id={id}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={add}
          disabled={disabled}
          placeholder={value.length === 0 ? 'Ex.: lead-ads, consignado' : ''}
          className="min-w-24 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
          aria-describedby={`${id}-hint`}
        />
      </div>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        Aplicadas a todo lead deste formulário. Separe com Enter ou vírgula.
      </p>
    </div>
  );
};

type LeadFormSheetProps = {
  form: MetaLeadFormView | null;
  assetId: string;
  canManage: boolean;
  /** Abriu pelo interruptor "ligar": destaca o que falta para ligar. */
  intent?: 'configure' | 'enable';
  onOpenChange: (open: boolean) => void;
};

/** Configurar formulário: Campos, Distribuição, Consentimento, Histórico e lead de teste. */
export const LeadFormSheet = ({ form, assetId, canManage, intent = 'configure', onOpenChange }: LeadFormSheetProps) => {
  const open = Boolean(form);
  const baseId = useId();
  const suggestion = useMappingSuggestion(form?.id ?? null);
  const queues = useQueues({ enabled: open });
  const users = useUsersQuery('active');
  const update = useUpdateLeadForm(assetId);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [initial, setInitial] = useState<string>('');
  const [showErrors, setShowErrors] = useState(false);
  const [saveProblem, setSaveProblem] = useState<ResolvedMetaProblem | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // O usuário mexeu em algo? (só então perguntamos antes de fechar e paramos de aplicar a sugestão).
  const editedRef = useRef(false);

  useEffect(() => {
    editedRef.current = false;
    setShowErrors(intent === 'enable');
    setSaveProblem(null);
  }, [form?.id]);

  // Rascunho = o que está salvo + a sugestão automática para perguntas ainda sem destino.
  useEffect(() => {
    if (!form) {
      setDraft(null);
      return;
    }
    if (editedRef.current) return;
    setDraft(draftFrom(form, mergeMapping(form.questions, form.fieldMapping, suggestion.data?.fieldMapping)));
    // Comparação com o servidor: sugestões ainda não salvas contam como alteração a salvar.
    setInitial(JSON.stringify(draftFrom(form, mergeMapping(form.questions, form.fieldMapping, null))));
  }, [form?.id, suggestion.data]);

  const validation = useMemo(
    () => validateMapping(draft?.fieldMapping ?? {}, form?.questions ?? []),
    [draft?.fieldMapping, form?.questions],
  );
  const dirty = Boolean(draft) && JSON.stringify(draft) !== initial;
  const readOnly = !canManage;

  if (!form) return <Sheet open={false} onOpenChange={onOpenChange} />;

  const formStatus = describeFormStatus(form.status);
  const issue = form.issue ? issueToProblem(form.issue) : null;

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    editedRef.current = true;
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  };

  const save = async (enable: boolean | null) => {
    if (!draft) return;
    const willBeEnabled = enable ?? form.enabled;
    if (!validation.canSave || (willBeEnabled && !validation.canEnable)) {
      setShowErrors(true);
      return;
    }
    if (draft.ownerStrategy === 'FIXED' && !draft.ownerId) {
      setShowErrors(true);
      return;
    }
    setSaveProblem(null);
    const input: UpdateLeadFormInput = {
      fieldMapping: draft.fieldMapping,
      queueId: draft.queueId,
      ownerStrategy: draft.ownerStrategy,
      ownerId: draft.ownerStrategy === 'FIXED' ? draft.ownerId : null,
      tags: draft.tags,
      recordConsent: draft.recordConsent,
    };
    if (enable !== null) input.enabled = enable;
    try {
      await update.mutateAsync({ formId: form.id, input });
      setInitial(JSON.stringify(draft));
      editedRef.current = false;
      toast.success(enable ? `${form.name} ligado.` : 'Configuração salva.', {
        description: 'Vale para os próximos leads.',
      });
      onOpenChange(false);
    } catch (error) {
      setSaveProblem(resolveMetaProblem(error, 'Não foi possível salvar o formulário'));
    }
  };

  const requestClose = (value: boolean) => {
    if (value) return;
    if (editedRef.current && dirty && canManage) setConfirmDiscard(true);
    else onOpenChange(false);
  };

  const ownerMissing = showErrors && draft?.ownerStrategy === 'FIXED' && !draft.ownerId;

  return (
    <>
      <Sheet open={open} onOpenChange={requestClose}>
        <SheetContent side="right" className="w-full gap-0 overflow-y-auto p-0 sm:max-w-[640px]">
          <div className="flex min-h-full flex-col">
            <SheetHeader className="gap-1.5 border-b border-border px-6 py-5 pr-12">
              <SheetTitle className="text-lg">{form.name}</SheetTitle>
              <SheetDescription asChild>
                <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', TONE_SOFT_CLASSES[formStatus.tone])}>
                    {formStatus.label}
                  </span>
                  <span>{form.enabled ? 'Ligado no LeadEngine' : 'Desligado no LeadEngine'}</span>
                </div>
              </SheetDescription>
            </SheetHeader>

            <div className="flex-1 space-y-8 px-6 py-5">
              {readOnly ? (
                <p className="rounded-md bg-surface-sunken px-3 py-2 text-sm text-muted-foreground">
                  Você está vendo em modo leitura. Só administradores alteram formulários.
                </p>
              ) : null}
              {issue ? <IssueCallout problem={issue} live="none" /> : null}
              {saveProblem ? <IssueCallout problem={saveProblem} tone="danger" /> : null}

              {draft ? (
                <>
                  <Section id={`${baseId}-fields`} title="Campos" description="Para onde vai cada resposta do formulário.">
                    <FieldMappingSection
                      questions={form.questions}
                      mapping={draft.fieldMapping}
                      sample={suggestion.data?.sample ?? null}
                      loadingSample={suggestion.isLoading}
                      validation={validation}
                      showErrors={showErrors}
                      disabled={readOnly}
                      onChange={(mapping) => set('fieldMapping', mapping)}
                    />
                  </Section>

                  <Section id={`${baseId}-routing`} title="Distribuição" description="Quem recebe os leads deste formulário.">
                    <div className="space-y-5">
                      <QueueSelect
                        className="max-w-sm"
                        label="Fila"
                        value={draft.queueId}
                        onChange={(queueId) => set('queueId', queueId)}
                        queues={queues.data}
                        loading={queues.isLoading}
                        disabled={readOnly}
                      />
                      <fieldset className="space-y-2">
                        <legend className="text-sm font-medium text-foreground">Dono do lead</legend>
                        <RadioGroup
                          value={draft.ownerStrategy}
                          onValueChange={(value: string) => set('ownerStrategy', value as OwnerStrategy)}
                          disabled={readOnly}
                          className="gap-2"
                        >
                          {OWNER_OPTIONS.map((option) => (
                            <div key={option.value} className="flex items-start gap-2.5">
                              <RadioGroupItem id={`${baseId}-owner-${option.value}`} value={option.value} className="mt-0.5" />
                              <Label htmlFor={`${baseId}-owner-${option.value}`} className="flex-col items-start gap-0 font-normal">
                                <span className="text-sm text-foreground">{option.label}</span>
                                <span className="text-xs text-muted-foreground">{option.hint}</span>
                              </Label>
                            </div>
                          ))}
                        </RadioGroup>
                        {draft.ownerStrategy === 'FIXED' ? (
                          <div className="max-w-sm space-y-1.5 pl-6.5">
                            <Label htmlFor={`${baseId}-owner-user`}>Pessoa</Label>
                            <NativeSelect
                              id={`${baseId}-owner-user`}
                              value={draft.ownerId ?? ''}
                              onChange={(event) => set('ownerId', event.target.value || null)}
                              disabled={readOnly}
                              aria-invalid={ownerMissing || undefined}
                            >
                              <option value="">Escolha uma pessoa</option>
                              {(users.data ?? []).map((user) => (
                                <option key={user.id} value={user.id}>
                                  {user.name}
                                </option>
                              ))}
                            </NativeSelect>
                            {ownerMissing ? (
                              <p role="alert" className="text-xs text-danger-soft-foreground">
                                Escolha quem recebe os leads.
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                        <p className="text-xs text-muted-foreground">Se o contato já existe, ele continua com o mesmo dono.</p>
                      </fieldset>
                      <TagsInput value={draft.tags} onChange={(tags) => set('tags', tags)} disabled={readOnly} />
                    </div>
                  </Section>

                  <Section id={`${baseId}-consent`} title="Consentimento">
                    <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
                      <div className="space-y-1">
                        <Label htmlFor={`${baseId}-consent-switch`} className="text-sm font-medium">
                          Registrar o consentimento do formulário
                        </Label>
                        <p className="text-sm text-muted-foreground">
                          Guardamos o texto do formulário e as caixas que a pessoa marcou como prova de que ela aceitou ser
                          contatada (LGPD). Ligue se o seu formulário pede essa autorização.
                        </p>
                      </div>
                      <Switch
                        id={`${baseId}-consent-switch`}
                        checked={draft.recordConsent}
                        onCheckedChange={(value: boolean) => set('recordConsent', value)}
                        disabled={readOnly}
                      />
                    </div>
                  </Section>

                  <Section id={`${baseId}-history`} title="Histórico">
                    <HistorySection form={form} canManage={canManage} />
                  </Section>

                  <Section id={`${baseId}-test`} title="Lead de teste">
                    <TestLeadPanel formId={form.id} canManage={canManage} dirty={dirty} />
                  </Section>
                </>
              ) : null}
            </div>

            {canManage ? (
              <SheetFooter className="sticky bottom-0 flex-row flex-wrap items-center justify-end gap-2 border-t border-border bg-background px-6 py-4">
                <p className="mr-auto hidden text-xs text-muted-foreground sm:block">Alterações valem para os próximos leads.</p>
                <Button type="button" variant="ghost" onClick={() => requestClose(false)} disabled={update.isPending}>
                  Cancelar
                </Button>
                {form.enabled ? (
                  <Button type="button" onClick={() => void save(null)} disabled={update.isPending || !dirty}>
                    {update.isPending ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                    Salvar alterações
                  </Button>
                ) : (
                  <>
                    <Button type="button" variant="outline" onClick={() => void save(null)} disabled={update.isPending || !dirty}>
                      Salvar
                    </Button>
                    <Button type="button" onClick={() => void save(true)} disabled={update.isPending}>
                      {update.isPending ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                      Salvar e ligar
                    </Button>
                  </>
                )}
              </SheetFooter>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>

      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Descartar as alterações?</AlertDialogTitle>
            <AlertDialogDescription>O que você mudou neste formulário ainda não foi salvo.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Continuar editando</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmDiscard(false);
                onOpenChange(false);
              }}
            >
              Descartar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export default LeadFormSheet;

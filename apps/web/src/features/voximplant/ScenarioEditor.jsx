import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, ArrowLeft, ArrowRight, Database, ExternalLink, Flag, MessageCircle, MessageSquare, Phone, Shapes, Volume2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { cn } from '@/lib/utils';
import { ChipsInput } from './ChipsInput';
import { renderPreview, SAMPLE_VALUES } from './spreadsheet';
import { publishScenario, readScenario, readVoices, saveScenarioDraft } from './vox-api';
import { VoicePicker, voiceSettingsFrom } from './VoicePicker';

const KIND = {
  call: { icon: Phone, name: 'Ligação' },
  question: { icon: MessageSquare, name: 'Pergunta' },
  speech: { icon: Volume2, name: 'Fala' },
  whatsapp: { icon: MessageCircle, name: 'Mensagem de WhatsApp' },
  data: { icon: Database, name: 'Anotação' },
  end: { icon: Flag, name: 'Fim' },
  other: { icon: Shapes, name: 'Outro passo' },
};
const LIMITS = { speech: 2000, whatsapp: 4000 };
const COMMON_VARIABLES = ['first_name', 'saque', 'saque_extenso', 'convenio', 'matricula', 'phone'];
const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

const keyOf = (stepId, field) => `${stepId}|${field}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Valor original de um campo editável no passo. */
function originalValue(step, field) {
  if (field.startsWith('answers.')) {
    const [, answerId] = field.split('.');
    return step.fields.answers?.find((answer) => answer.id === answerId)?.phrases ?? [];
  }
  return step.fields[field];
}

const isConflict = (error) => error?.status === 409;

function VariableTextarea({ id, label, value, onChange, variables, limit, disabled, description }) {
  const ref = useRef(null);
  function insert(name) {
    const token = `{{${name}}}`;
    const element = ref.current;
    const start = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}${token}${value.slice(end)}`.slice(0, limit);
    onChange(next);
    requestAnimationFrame(() => {
      if (!element) return;
      element.focus();
      element.setSelectionRange(start + token.length, start + token.length);
    });
  }
  return (
    <div className="space-y-1.5">
      <div className="flex items-end justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        <span className={cn('text-xs tabular-nums text-muted-foreground', value.length > limit * 0.9 && 'text-amber-700 dark:text-amber-400')}>{value.length}/{limit}</span>
      </div>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}
      <Textarea id={id} ref={ref} value={value} rows={4} maxLength={limit} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
      {!disabled && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label={`Inserir informação em ${label}`}>
          <span className="text-xs text-muted-foreground">Inserir:</span>
          {variables.map((name) => (
            <button key={name} type="button" className="rounded-md border px-1.5 py-0.5 font-mono text-xs hover:bg-muted" onClick={() => insert(name)}>{`{{${name}}}`}</button>
          ))}
        </div>
      )}
      {value && (
        <p className="whitespace-pre-line rounded-md bg-muted/60 px-3 py-2 text-sm" aria-label={`Prévia de ${label}`}>
          <span className="mb-0.5 block text-xs font-medium text-muted-foreground">Prévia com dados de exemplo</span>
          {renderPreview(value)}
        </p>
      )}
    </div>
  );
}

function StepCard({ step, steps, value, setValue, variables, canEdit }) {
  const kind = KIND[step.kind] ?? KIND.other;
  const Icon = kind.icon;
  const labelOf = (id) => {
    const target = steps.find((item) => item.id === id);
    return target ? (target.label || (KIND[target.kind] ?? KIND.other).name) : 'outro passo';
  };
  const field = (name) => value(step, name);
  const editable = canEdit && step.kind !== 'data' && step.kind !== 'end' && step.kind !== 'other';

  return (
    <li className="relative pl-10">
      <span className="absolute left-0 top-3 flex size-7 items-center justify-center rounded-full border bg-background">
        <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
      </span>
      <Card className="gap-0 py-0">
        <CardContent className="space-y-3 px-4 py-3">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h3 className="font-medium">{step.label || kind.name}</h3>
            {step.label && <span className="text-xs text-muted-foreground">{kind.name}</span>}
          </div>

          {step.warning && (
            <p role="alert" className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" /> {step.warning}
            </p>
          )}

          {step.kind === 'call' && (
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              <div className="flex items-center gap-2">
                <Label htmlFor={`dial-${step.id}`} className="font-normal">Deixar tocando por</Label>
                <Input id={`dial-${step.id}`} type="number" min={10} max={120} className="h-8 w-20" disabled={!editable}
                  value={field('dialSeconds') ?? ''} onChange={(event) => setValue(step, 'dialSeconds', event.target.value === '' ? '' : Number(event.target.value))} />
                <span className="text-sm text-muted-foreground">segundos</span>
              </div>
              <div className="flex items-center gap-2">
                <Switch id={`vmd-${step.id}`} checked={Boolean(field('voicemailDetection'))} disabled={!editable} onCheckedChange={(checked) => setValue(step, 'voicemailDetection', checked)} />
                <Label htmlFor={`vmd-${step.id}`} className="font-normal">Detectar caixa postal</Label>
              </div>
            </div>
          )}

          {(step.kind === 'question' || step.kind === 'speech') && (
            <VariableTextarea id={`text-${step.id}`} label="O que a ligação fala" value={field('text') ?? ''} limit={LIMITS.speech}
              variables={variables} disabled={!editable} onChange={(next) => setValue(step, 'text', next)} />
          )}

          {step.kind === 'question' && (
            <>
              <div className="space-y-3">
                {(step.fields.answers ?? []).map((answer) => (
                  <div key={answer.id} className="space-y-1.5">
                    <Label htmlFor={`answer-${step.id}-${answer.id}`}>Respostas entendidas como “{answer.label}”</Label>
                    <ChipsInput id={`answer-${step.id}-${answer.id}`} label={`Respostas entendidas como ${answer.label}`} disabled={!editable}
                      value={field(`answers.${answer.id}.phrases`) ?? []} placeholder="Digite uma frase e tecle Enter"
                      onChange={(phrases) => setValue(step, `answers.${answer.id}.phrases`, phrases)} />
                  </div>
                ))}
              </div>
              {step.fields.retryText !== undefined && (
                <VariableTextarea id={`retry-${step.id}`} label="Se não entender a resposta" value={field('retryText') ?? ''} limit={LIMITS.speech}
                  variables={variables} disabled={!editable} onChange={(next) => setValue(step, 'retryText', next)} />
              )}
            </>
          )}

          {step.kind === 'whatsapp' && (
            <>
              {step.fields.destination && <p className="text-xs text-muted-foreground">Enviada por: {step.fields.destination}</p>}
              <VariableTextarea id={`wa-${step.id}`} label="Texto da mensagem" value={field('text') ?? ''} limit={LIMITS.whatsapp}
                variables={variables} disabled={!editable} onChange={(next) => setValue(step, 'text', next)}
                description={step.fields.valid === false ? 'Ao salvar, a mensagem é corrigida e volta a ser enviada.' : undefined} />
            </>
          )}

          {step.kind === 'data' && step.fields.assignments?.length > 0 && (
            <ul className="space-y-0.5 text-sm text-muted-foreground">
              {step.fields.assignments.map((item) => (
                <li key={`${item.variable}=${item.value}`}>Anota <code className="text-foreground">{item.variable}</code> = <code className="text-foreground">{item.value}</code></li>
              ))}
            </ul>
          )}

          {step.next?.length > 0 && (
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Próximos passos">
              {step.next.map((item) => (
                <li key={`${item.label}-${item.to}`} className="flex items-center gap-1">
                  {item.label && <span className="font-medium text-foreground">{item.label}</span>}
                  <ArrowRight aria-hidden="true" className="size-3" />
                  <span>{labelOf(item.to)}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </li>
  );
}

export function ScenarioEditor({ scenarioId, connection, tenantKey, canManage, onBack }) {
  const queryClient = useQueryClient();
  const { revision } = connection;
  const queryKey = ['voximplant', tenantKey, 'scenario', revision, scenarioId];
  const query = useQuery({ queryKey, queryFn: ({ signal }) => readScenario({ id: scenarioId, revision }, signal), retry: false });
  const voicesQuery = useQuery({
    queryKey: ['voximplant', tenantKey, 'voices', revision],
    queryFn: ({ signal }) => readVoices({ revision }, signal),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
  const [edits, setEdits] = useState({});
  const [voiceEdit, setVoiceEdit] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState(null);
  const busy = useRef(false);
  const scenario = query.data;

  const value = (step, field) => {
    const key = keyOf(step.id, field);
    return Object.hasOwn(edits, key) ? edits[key] : originalValue(step, field);
  };
  const setValue = (step, field, next) => {
    const key = keyOf(step.id, field);
    setEdits((current) => {
      const copy = { ...current };
      if (same(next, originalValue(step, field))) delete copy[key];
      else copy[key] = next;
      return copy;
    });
  };
  const changes = scenario ? Object.entries(edits).map(([key, next]) => {
    const [stepId, field] = key.split('|');
    return { stepId, field, value: next };
  }) : [];
  const invalid = changes.some(({ field, value: next }) => field === 'dialSeconds' && (!Number.isInteger(next) || next < 10 || next > 120));
  const initialVoice = voiceSettingsFrom(scenario?.voice);
  const voiceSettings = voiceEdit ?? initialVoice;
  const setVoice = (next) => setVoiceEdit(same(next, initialVoice) ? null : next);
  const dirty = changes.length > 0 || voiceEdit !== null;
  // Estimativa do que uma ligação atendida fala: as perguntas e a fala final mais longa, com dados de exemplo.
  const spokenChars = scenario ? (() => {
    const spoken = (step) => renderPreview(value(step, 'text') ?? '').length;
    const questions = scenario.steps.filter((step) => step.kind === 'question').reduce((total, step) => total + spoken(step), 0);
    const speeches = scenario.steps.filter((step) => step.kind === 'speech').map(spoken);
    return questions + (speeches.length ? Math.max(...speeches) : 0);
  })() : 0;

  const afterLoad = (view) => {
    queryClient.setQueryData(queryKey, view);
    void queryClient.invalidateQueries({ queryKey: ['voximplant', tenantKey, 'resources'] });
    setEdits({});
    setVoiceEdit(null);
  };
  const onError = (error) => setProblem(isConflict(error)
    ? { conflict: true, message: 'O roteiro mudou desde que você abriu (talvez alguém editou na Vox). Recarregue para ver a versão atual.' }
    : { message: getFriendlyErrorMessage(error) });

  const save = useMutation({ mutationFn: saveScenarioDraft, retry: false });
  const publish = useMutation({ mutationFn: publishScenario, retry: false });
  const pending = save.isPending || publish.isPending;

  async function onSave() {
    if (busy.current || !dirty || invalid) return null;
    busy.current = true;
    setProblem(null);
    try {
      const view = await save.mutateAsync({
        id: scenarioId, revision, draftVersionId: scenario.draftVersionId, changes, ...(voiceEdit ? { voice: voiceEdit } : {}),
      });
      afterLoad(view);
      toast.success('Rascunho salvo. Publique para valer nas ligações.');
      return view;
    } catch (error) {
      onError(error);
      return null;
    } finally {
      busy.current = false;
    }
  }

  async function onPublish() {
    setConfirming(false);
    let current = scenario;
    if (dirty) {
      current = await onSave();
      if (!current) return;
    }
    if (busy.current) return;
    busy.current = true;
    setProblem(null);
    try {
      const view = await publish.mutateAsync({ id: scenarioId, revision, draftVersionId: current.draftVersionId });
      afterLoad(view);
      toast.success('Roteiro publicado.');
    } catch (error) {
      onError(error);
    } finally {
      busy.current = false;
    }
  }

  function reload() {
    setEdits({});
    setVoiceEdit(null);
    setProblem(null);
    void query.refetch();
  }

  const variables = scenario ? [...new Set([...scenario.variables, ...COMMON_VARIABLES])].filter((name) => Object.hasOwn(SAMPLE_VALUES, name) || scenario.variables.includes(name)) : [];

  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" onClick={() => {
        if (dirty && !window.confirm('Sair sem salvar as alterações?')) return;
        onBack();
      }}>
        <ArrowLeft aria-hidden="true" /> Roteiros
      </Button>
      {query.isPending && <p role="status" className="text-sm text-muted-foreground">Carregando roteiro…</p>}
      {query.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(query.error)}</p>}
      {scenario && (
        <>
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-xl font-semibold tracking-tight">{scenario.title}</h2>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {scenario.inUse && <Badge>Em uso por campanha</Badge>}
                {(scenario.hasUnpublishedChanges || dirty) && <Badge variant="secondary">Alterações não publicadas</Badge>}
                <span>{scenario.publishedAt ? `Publicado em ${dateTime.format(new Date(scenario.publishedAt))}` : 'Nunca publicado'}</span>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" asChild>
                <a href="https://kit.voximplant.com/" target="_blank" rel="noreferrer"><ExternalLink aria-hidden="true" /> Abrir no editor da Vox</a>
              </Button>
              {canManage && (
                <>
                  <Button variant="outline" onClick={onSave} disabled={!dirty || invalid || pending}>{save.isPending ? 'Salvando…' : 'Salvar rascunho'}</Button>
                  <Button onClick={() => setConfirming(true)} disabled={invalid || pending || (!dirty && !scenario.hasUnpublishedChanges)}>{publish.isPending ? 'Publicando…' : 'Publicar'}</Button>
                </>
              )}
            </div>
          </header>
          {scenario.inUse && (
            <p className="flex gap-2 rounded-lg border px-3 py-2 text-sm text-muted-foreground">
              <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-600" />
              Este roteiro está em uso. Ao publicar, as próximas ligações das campanhas já saem com o texto novo.
            </p>
          )}
          <p className="text-sm text-muted-foreground">Aqui você muda o que a ligação fala, a voz e as mensagens. Para mudar a ordem dos passos ou criar caminhos novos, use o editor da Vox.</p>
          {problem && (
            <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive">
              <span>{problem.message}</span>
              {problem.conflict && <Button size="sm" variant="outline" onClick={reload}>Recarregar roteiro</Button>}
            </div>
          )}
          {invalid && <p role="alert" className="text-sm text-destructive">O tempo tocando deve ficar entre 10 e 120 segundos.</p>}
          {scenario.voice?.blocks > 0 && (
            <VoicePicker current={scenario.voice} value={voiceSettings} onChange={setVoice} catalog={voicesQuery}
              disabled={!canManage || pending} spokenChars={spokenChars} />
          )}
          <ol className="relative space-y-3 before:absolute before:bottom-3 before:left-3.5 before:top-3 before:w-px before:bg-border" aria-label="Passos do roteiro">
            {scenario.steps.map((step) => (
              <StepCard key={step.id} step={step} steps={scenario.steps} value={value} setValue={setValue} variables={variables} canEdit={canManage && !pending} />
            ))}
          </ol>
          <AlertDialog open={confirming} onOpenChange={setConfirming}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Publicar roteiro?</AlertDialogTitle>
                <AlertDialogDescription>
                  {scenario.inUse
                    ? 'Este roteiro está sendo usado por uma campanha. As próximas ligações já vão usar a versão nova, inclusive as que estão na fila agora.'
                    : 'A versão nova passa a valer para as campanhas que usarem este roteiro.'}
                  {dirty ? ' As alterações não salvas serão salvas antes.' : ''}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancelar</AlertDialogCancel>
                <AlertDialogAction onClick={onPublish}>{scenario.inUse ? 'Publicar mesmo assim' : 'Publicar'}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </div>
  );
}

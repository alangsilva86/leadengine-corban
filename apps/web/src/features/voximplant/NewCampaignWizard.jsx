import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, CheckCircle2, FileSpreadsheet, Upload, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { cn } from '@/lib/utils';
import { ChipsInput } from './ChipsInput';
import { detectPhoneColumn, readSpreadsheet, slugify } from './spreadsheet';
import { createCampaign, previewAudience, readResources, readScenario } from './vox-api';

const STEPS = ['Campanha', 'Contatos', 'Quando ligar', 'Revisar'];
export const LEAD_STAGES = [
  ['novo', 'Novo'], ['contato', 'Em contato'], ['qualificacao', 'Qualificação'], ['proposta', 'Proposta'],
  ['documentacao', 'Documentação'], ['averbacao', 'Averbação'], ['liquidacao', 'Liquidação'], ['ganho', 'Ganho'],
  ['perdido', 'Perdido'], ['reciclar', 'Reciclar'],
];
export const EXCLUDED_LABELS = {
  INVALID_PHONE: 'Telefone inválido',
  NO_PHONE: 'Sem telefone',
  DUPLICATE: 'Telefone repetido na lista',
  OPT_OUT: 'Pediram para não receber contato',
  SUPPRESSED: 'Na lista de bloqueio (Não Me Perturbe, listas estaduais ou bloqueio manual)',
  BLOCKED: 'Contato bloqueado no LeadEngine',
  DECEASED: 'Falecido',
  DATA_EXPIRED: 'Dados do Margens com prazo de uso vencido',
  NO_LEGAL_BASIS: 'Sem autorização registrada para contato',
  INSS_RESTRICTED: 'Beneficiário do INSS sem autorização direta (ou nos 180 dias da concessão)',
};
const INTERVALS = [[30, '30 min'], [60, '1 hora'], [120, '2 horas'], [240, '4 horas']];
const LAUNCH = {
  draft: { label: 'Salvar como rascunho', hint: 'Nada é discado. Você inicia depois pela lista de campanhas.', submit: 'Criar rascunho' },
  now: { label: 'Iniciar agora', hint: 'As ligações começam assim que a Vox publicar a lista, dentro do horário escolhido.', submit: 'Criar e iniciar ligações' },
  schedule: { label: 'Agendar', hint: 'A campanha começa na data e hora escolhidas.', submit: 'Criar e agendar' },
};
const number = new Intl.NumberFormat('pt-BR');
const VARIABLE_NAME = /^[a-z_][a-z0-9_]*$/;

const emptyForm = () => ({
  title: '', scenarioId: '', phoneNumberId: '',
  sourceType: null, sheet: null, phoneColumn: '', variableNames: {}, crm: { stages: [], tags: [], convenios: [] },
  maxLines: null, start: '09:00', end: '18:00', attempts: 1, interval: 60, launchMode: 'draft', launchAt: '',
});

function useDebounced(value, delay) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

function buildSource(form) {
  if (form.sourceType === 'rows') {
    if (!form.sheet || !form.phoneColumn) return null;
    const variables = Object.entries(form.variableNames)
      .filter(([column, name]) => column !== form.phoneColumn && name)
      .map(([column, name]) => ({ column, name }));
    const columns = [form.phoneColumn, ...variables.map((item) => item.column)];
    const rows = form.sheet.rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column] ?? ''])));
    return { type: 'rows', phoneColumn: form.phoneColumn, variables, rows };
  }
  if (form.sourceType === 'crm') {
    const source = { type: 'crm' };
    if (form.crm.stages.length) source.stages = form.crm.stages;
    if (form.crm.tags.length) source.tags = form.crm.tags;
    if (form.crm.convenios.length) source.convenios = form.crm.convenios;
    return source;
  }
  return null;
}

function variableProblems(form) {
  const names = Object.entries(form.variableNames).filter(([column, name]) => column !== form.phoneColumn && name).map(([, name]) => name);
  if (names.some((name) => !VARIABLE_NAME.test(name))) return 'Use só letras minúsculas, números e _ no nome das variáveis (ex.: primeiro_nome).';
  if (new Set(names).size !== names.length) return 'Duas colunas estão com o mesmo nome de variável.';
  if (names.includes('phone')) return 'O nome "phone" é reservado para o telefone.';
  return null;
}

function Stepper({ step }) {
  return (
    <ol className="flex flex-wrap items-center gap-2 text-sm" aria-label="Etapas">
      {STEPS.map((label, index) => (
        <li key={label} className="flex items-center gap-2" aria-current={index === step ? 'step' : undefined}>
          <span className={cn(
            'flex size-6 items-center justify-center rounded-full border text-xs font-medium',
            index < step && 'border-primary bg-primary text-primary-foreground',
            index === step && 'border-primary text-primary',
            index > step && 'text-muted-foreground',
          )}>
            {index < step ? <Check aria-hidden="true" className="size-3.5" /> : index + 1}
          </span>
          <span className={index === step ? 'font-medium' : 'text-muted-foreground'}>{label}</span>
          {index < STEPS.length - 1 && <span aria-hidden="true" className="h-px w-4 bg-border" />}
        </li>
      ))}
    </ol>
  );
}

function ChoiceCard({ selected, icon: Icon, title, description, onClick }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn('flex flex-1 items-start gap-3 rounded-lg border p-4 text-left transition-colors hover:bg-muted/50', selected && 'border-primary ring-1 ring-primary')}
    >
      <Icon aria-hidden="true" className="mt-0.5 size-5 text-muted-foreground" />
      <span className="space-y-1">
        <span className="block font-medium">{title}</span>
        <span className="block text-sm text-muted-foreground">{description}</span>
      </span>
    </button>
  );
}

function FileDrop({ sheet, onFile, onClear, error, loading }) {
  const [over, setOver] = useState(false);
  if (sheet) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm">
        <span className="flex items-center gap-2">
          <FileSpreadsheet aria-hidden="true" className="size-4 text-muted-foreground" />
          <strong>{sheet.fileName}</strong>
          <span className="text-muted-foreground">{number.format(sheet.rows.length)} linhas</span>
        </span>
        <Button type="button" size="sm" variant="ghost" onClick={onClear}>Trocar arquivo</Button>
        {sheet.truncated && <p className="w-full text-xs text-amber-700 dark:text-amber-400">A planilha tem mais de 20.000 linhas; só as primeiras 20.000 serão usadas.</p>}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <label
        htmlFor="vox-wizard-file"
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          const file = event.dataTransfer?.files?.[0];
          if (file) onFile(file);
        }}
        className={cn('flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center text-sm', over && 'border-primary bg-primary/5')}
      >
        <Upload aria-hidden="true" className="size-6 text-muted-foreground" />
        <span className="font-medium">{loading ? 'Lendo a planilha…' : 'Arraste a planilha aqui ou clique para escolher'}</span>
        <span className="text-xs text-muted-foreground">Excel (.xlsx) ou CSV. A primeira linha deve ter os nomes das colunas.</span>
      </label>
      <input id="vox-wizard-file" type="file" accept=".csv,.xlsx,.txt,text/csv" className="sr-only" disabled={loading} onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) onFile(file);
      }} />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

function Coverage({ required, available }) {
  if (!required?.length) return null;
  return (
    <div className="space-y-1.5 rounded-lg border px-3 py-2.5 text-sm">
      <p className="font-medium">O roteiro usa estas informações</p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1">
        {required.map((name) => {
          const ok = available.includes(name);
          return (
            <li key={name} className={cn('flex items-center gap-1', ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400')}>
              {ok ? <CheckCircle2 aria-hidden="true" className="size-3.5" /> : <AlertTriangle aria-hidden="true" className="size-3.5" />}
              <code>{`{{${name}}}`}</code>
              <span className="sr-only">{ok ? 'coberta' : 'faltando'}</span>
            </li>
          );
        })}
      </ul>
      {required.some((name) => !available.includes(name)) && (
        <p className="text-xs text-muted-foreground">Sem a informação marcada em amarelo, a fala sai com esse trecho vazio.</p>
      )}
    </div>
  );
}

function AudienceSummary({ preview, loading, error }) {
  if (loading && !preview) return <p role="status" className="text-sm text-muted-foreground">Conferindo os contatos…</p>;
  if (error) return <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(error)}</p>;
  if (!preview) return null;
  const { counts, sample } = preview;
  const excluded = Object.entries(counts.excluded ?? {}).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
  const columns = sample?.length ? Object.keys(sample[0]) : [];
  return (
    <div className="space-y-3" aria-live="polite">
      <p className="text-base">
        <strong className="tabular-nums">{number.format(counts.eligible)}</strong> {counts.eligible === 1 ? 'contato será chamado' : 'contatos serão chamados'}
        <span className="text-sm text-muted-foreground"> de {number.format(counts.total)} encontrados</span>
      </p>
      {excluded.length > 0 && (
        <div className="rounded-lg border px-3 py-2.5 text-sm">
          <p className="mb-1 font-medium">Ficam de fora</p>
          <ul className="space-y-0.5">
            {excluded.map(([reason, count]) => (
              <li key={reason} className="flex justify-between gap-3">
                <span className="text-muted-foreground">{EXCLUDED_LABELS[reason] ?? reason}</span>
                <span className="tabular-nums">{number.format(count)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {columns.length > 0 && (
        <div>
          <p className="mb-1 text-sm font-medium">Exemplo dos primeiros contatos</p>
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader><TableRow>{columns.map((column) => <TableHead key={column}>{column}</TableHead>)}</TableRow></TableHeader>
              <TableBody>
                {sample.map((row) => (
                  <TableRow key={JSON.stringify(row)}>{columns.map((column) => <TableCell key={column} className="whitespace-nowrap">{row[column]}</TableCell>)}</TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, htmlFor, children, hint }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

const selectClass = 'h-9 w-full rounded-md border border-input bg-background px-3 text-sm';

export function NewCampaignWizard({ open, onOpenChange, connection, tenantKey, onEditScenario }) {
  const queryClient = useQueryClient();
  const { revision } = connection;
  const [step, setStep] = useState(0);
  const [form, setForm] = useState(emptyForm);
  const [fileError, setFileError] = useState(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const submitting = useRef(false);
  const update = (patch) => setForm((current) => ({ ...current, ...patch }));

  const resources = useQuery({
    queryKey: ['voximplant', tenantKey, 'resources', revision],
    queryFn: ({ signal }) => readResources({ revision }, signal),
    enabled: open,
    retry: false,
  });
  const scenario = useQuery({
    queryKey: ['voximplant', tenantKey, 'scenario', revision, Number(form.scenarioId)],
    queryFn: ({ signal }) => readScenario({ id: Number(form.scenarioId), revision }, signal),
    enabled: open && Boolean(form.scenarioId),
    retry: false,
  });

  const lines = resources.data?.lines;
  // O modelo antigo (o que a conta usa) limita só pelo total de linhas da conta, não pelas "livres" do discador novo.
  const available = lines?.max ?? 0;
  useEffect(() => {
    if (lines && form.maxLines === null) update({ maxLines: Math.max(1, Math.min(available, 5)) });
  }, [lines, available, form.maxLines]);

  const source = useMemo(() => buildSource(form), [form]);
  const debouncedSource = useDebounced(source, form.sourceType === 'crm' ? 450 : 0);
  const sourceKey = useMemo(() => {
    if (!debouncedSource) return null;
    if (debouncedSource.type === 'rows') {
      return ['rows', form.sheet?.fileName, form.sheet?.rows.length, debouncedSource.phoneColumn, JSON.stringify(debouncedSource.variables)];
    }
    return ['crm', JSON.stringify(debouncedSource)];
  }, [debouncedSource, form.sheet]);
  const namingProblem = form.sourceType === 'rows' ? variableProblems(form) : null;
  const preview = useQuery({
    queryKey: ['voximplant', tenantKey, 'audience', revision, ...(sourceKey ?? [])],
    queryFn: ({ signal }) => previewAudience({ revision, source: debouncedSource }, signal),
    enabled: open && Boolean(debouncedSource) && !namingProblem,
    placeholderData: (previous) => previous,
    retry: false,
    staleTime: 30_000,
  });

  const create = useMutation({ mutationFn: createCampaign, retry: false });

  function reset() {
    setStep(0);
    setForm(emptyForm());
    setFileError(null);
    setSubmitError(null);
  }

  function close(next) {
    if (!next && create.isPending) return;
    onOpenChange(next);
    if (!next) reset();
  }

  async function onFile(file) {
    setFileError(null);
    setFileLoading(true);
    try {
      const table = await readSpreadsheet(file);
      if (!table.headers.length || !table.rows.length) throw new Error('A planilha está vazia ou não tem linhas depois do cabeçalho.');
      const phoneColumn = detectPhoneColumn(table.headers, table.rows) ?? '';
      const variableNames = Object.fromEntries(table.headers.filter((header) => header !== phoneColumn).map((header) => [header, slugify(header)]));
      update({ sheet: { ...table, fileName: file.name }, phoneColumn, variableNames });
    } catch (error) {
      setFileError(error instanceof Error && error.message ? error.message : 'Não foi possível ler a planilha.');
    } finally {
      setFileLoading(false);
    }
  }

  const scenarios = resources.data?.scenarios ?? [];
  const phoneNumbers = resources.data?.phoneNumbers ?? [];
  const requiredVariables = scenario.data?.variables ?? [];
  // A prévia traz também as variáveis que o LeadEngine cria (valor por extenso, ex.: saque_extenso).
  const availableVariables = form.sourceType === 'rows'
    ? [...new Set(['phone', ...Object.entries(form.variableNames).filter(([column, name]) => column !== form.phoneColumn && name).map(([, name]) => name),
      ...(preview.data?.variables ?? [])])]
    : (preview.data?.variables ?? []);
  const eligible = preview.data?.counts.eligible ?? 0;
  const previewCurrent = !preview.isPlaceholderData && !preview.isFetching && preview.isSuccess;
  const scheduleAt = form.launchAt ? new Date(form.launchAt) : null;

  const stepProblem = [
    () => {
      if (!form.title.trim()) return 'Dê um nome para a campanha.';
      if (!form.scenarioId) return 'Escolha o roteiro.';
      if (!form.phoneNumberId) return 'Escolha o número que vai ligar.';
      return null;
    },
    () => {
      if (!form.sourceType) return 'Escolha de onde vêm os contatos.';
      if (form.sourceType === 'rows' && !form.sheet) return 'Envie a planilha de contatos.';
      if (form.sourceType === 'rows' && !form.phoneColumn) return 'Diga qual coluna tem o telefone.';
      if (namingProblem) return namingProblem;
      if (!previewCurrent) return 'Aguarde a conferência dos contatos.';
      if (eligible === 0) return 'Nenhum contato pode ser chamado com esta seleção.';
      return null;
    },
    () => {
      if (available < 1) return 'A conta da Vox não tem linhas de ligação.';
      if (!Number.isInteger(form.maxLines) || form.maxLines < 1 || form.maxLines > available) return `Escolha de 1 a ${available} linhas.`;
      if (!form.start || !form.end || form.start >= form.end) return 'O horário final precisa ser depois do inicial.';
      return null;
    },
    () => {
      if (form.launchMode === 'schedule' && (!scheduleAt || Number.isNaN(scheduleAt.getTime()) || scheduleAt <= new Date())) {
        return 'Escolha uma data e hora no futuro para o agendamento.';
      }
      return null;
    },
  ][step]();

  async function submit() {
    if (submitting.current || stepProblem || !source) return;
    submitting.current = true;
    setSubmitError(null);
    const payload = {
      revision,
      title: form.title.trim(),
      scenarioId: Number(form.scenarioId),
      phoneNumberId: Number(form.phoneNumberId),
      maxLines: form.maxLines,
      workingTime: { start: form.start, end: form.end },
      attempts: { max: form.attempts, intervalMinutes: form.interval },
      launch: form.launchMode === 'schedule' ? { mode: 'schedule', at: scheduleAt.toISOString() } : { mode: form.launchMode },
      source,
    };
    try {
      const result = await create.mutateAsync(payload);
      const calls = result?.audience?.eligible ?? eligible;
      toast.success(form.launchMode === 'now'
        ? `Campanha criada. ${number.format(calls)} contatos na fila de ligação.`
        : form.launchMode === 'schedule' ? 'Campanha criada e agendada.' : 'Rascunho criado na Vox.');
      const skipped = result?.skippedVariables ?? [];
      if (skipped.length) {
        toast.warning(`O roteiro não usa ${skipped.join(', ')}: ${skipped.length === 1 ? 'essa coluna foi ignorada' : 'essas colunas foram ignoradas'}.`);
      }
      // Rascunho: a Vox já confere o que impediria iniciar depois (ex.: número sem transferência).
      for (const warning of result?.warnings ?? []) toast.warning(warning, { duration: 15_000 });
      void queryClient.invalidateQueries({ queryKey: ['voximplant', tenantKey, 'campaigns'] });
      void queryClient.invalidateQueries({ queryKey: ['voximplant', tenantKey, 'resources'] });
      onOpenChange(false);
      reset();
    } catch (error) {
      // A campanha ficou como rascunho na Vox: fecha para não criar outra a cada tentativa; inicia-se pela lista.
      if (error?.payload?.error?.details?.campaignId) {
        toast.error(`${getFriendlyErrorMessage(error)} Depois de corrigir, inicie o rascunho pela lista de campanhas.`, { duration: 20_000 });
        void queryClient.invalidateQueries({ queryKey: ['voximplant', tenantKey, 'campaigns'] });
        onOpenChange(false);
        reset();
        return;
      }
      setSubmitError(getFriendlyErrorMessage(error));
    } finally {
      submitting.current = false;
    }
  }

  const scenarioTitle = scenarios.find((item) => String(item.id) === String(form.scenarioId))?.title;
  const phoneLabel = phoneNumbers.find((item) => String(item.id) === String(form.phoneNumberId));
  const outsideBusinessHours = form.start < '08:00' || form.end > '20:00';

  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-3xl">
        <SheetHeader className="space-y-3">
          <SheetTitle>Nova campanha de ligação</SheetTitle>
          <SheetDescription>A Vox liga para cada contato e segue o roteiro escolhido.</SheetDescription>
          <Stepper step={step} />
        </SheetHeader>

        <div className="flex-1 space-y-5 px-4">
          {resources.isPending && <p role="status" className="text-sm text-muted-foreground">Carregando dados da conta…</p>}
          {resources.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(resources.error)}</p>}

          {lines && available < 1 && (
            <div role="alert" className="flex gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>A conta da Vox não tem linhas de ligação contratadas.</span>
            </div>
          )}

          {resources.isSuccess && step === 0 && (
            <div className="space-y-4">
              <Field label="Nome da campanha" htmlFor="vox-wizard-title">
                <Input id="vox-wizard-title" value={form.title} maxLength={150} placeholder="Ex.: Saque Fácil – Paraipaba dezembro" onChange={(event) => update({ title: event.target.value })} />
              </Field>
              <Field label="Roteiro da ligação" htmlFor="vox-wizard-scenario" hint="O roteiro define o que a ligação fala e o que acontece em cada resposta.">
                <select id="vox-wizard-scenario" className={selectClass} value={form.scenarioId} onChange={(event) => update({ scenarioId: event.target.value })}>
                  <option value="">Escolha um roteiro</option>
                  {scenarios.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
                </select>
              </Field>
              {form.scenarioId && onEditScenario && (
                <Button type="button" variant="link" className="h-auto px-0" onClick={() => onEditScenario(Number(form.scenarioId))}>Ver ou editar este roteiro</Button>
              )}
              <Field label="Número que vai ligar" htmlFor="vox-wizard-number">
                <select id="vox-wizard-number" className={selectClass} value={form.phoneNumberId} onChange={(event) => update({ phoneNumberId: event.target.value })}>
                  <option value="">Escolha um número</option>
                  {phoneNumbers.map((item) => <option key={item.id} value={item.id}>{item.label ? `${item.label} · ${item.number}` : item.number}</option>)}
                </select>
              </Field>
            </div>
          )}

          {resources.isSuccess && step === 1 && (
            <div className="space-y-4">
              <div className="flex flex-col gap-3 sm:flex-row">
                <ChoiceCard selected={form.sourceType === 'rows'} icon={FileSpreadsheet} title="Planilha" description="Envie um Excel ou CSV com telefone e as informações da fala." onClick={() => update({ sourceType: 'rows' })} />
                <ChoiceCard selected={form.sourceType === 'crm'} icon={Users} title="Leads do LeadEngine" description="Escolha leads por etapa, tag ou convênio. Só entra quem pode ser contatado." onClick={() => update({ sourceType: 'crm' })} />
              </div>

              {form.sourceType === 'rows' && (
                <div className="space-y-4">
                  <FileDrop sheet={form.sheet} onFile={onFile} loading={fileLoading} error={fileError} onClear={() => update({ sheet: null, phoneColumn: '', variableNames: {} })} />
                  {form.sheet && (
                    <>
                      <Field label="Coluna com o telefone" htmlFor="vox-wizard-phone-column">
                        <select id="vox-wizard-phone-column" className={selectClass} value={form.phoneColumn} onChange={(event) => update({ phoneColumn: event.target.value })}>
                          <option value="">Escolha a coluna</option>
                          {form.sheet.headers.map((header) => <option key={header} value={header}>{header}</option>)}
                        </select>
                      </Field>
                      <div className="space-y-2">
                        <p className="text-sm font-medium">Informações que o roteiro pode usar</p>
                        <p className="text-xs text-muted-foreground">Cada coluna vira uma variável, como {'{{first_name}}'}. Apague o nome para não enviar a coluna.</p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {form.sheet.headers.filter((header) => header !== form.phoneColumn).map((header) => (
                            <div key={header} className="flex items-center gap-2">
                              <Label htmlFor={`vox-var-${slugify(header)}`} className="w-32 shrink-0 truncate font-normal text-muted-foreground" title={header}>{header}</Label>
                              <Input
                                id={`vox-var-${slugify(header)}`}
                                className="h-8 font-mono text-xs"
                                value={form.variableNames[header] ?? ''}
                                maxLength={60}
                                onChange={(event) => update({ variableNames: { ...form.variableNames, [header]: event.target.value.trim() } })}
                              />
                            </div>
                          ))}
                        </div>
                        {namingProblem && <p role="alert" className="text-sm text-destructive">{namingProblem}</p>}
                      </div>
                    </>
                  )}
                </div>
              )}

              {form.sourceType === 'crm' && (
                <div className="space-y-4">
                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium">Etapa do lead</legend>
                    <div className="flex flex-wrap gap-2">
                      {LEAD_STAGES.map(([value, label]) => {
                        const active = form.crm.stages.includes(value);
                        return (
                          <Button key={value} type="button" size="sm" variant={active ? 'secondary' : 'outline'} aria-pressed={active} onClick={() => update({
                            crm: { ...form.crm, stages: active ? form.crm.stages.filter((item) => item !== value) : [...form.crm.stages, value] },
                          })}>
                            {label}
                          </Button>
                        );
                      })}
                    </div>
                    <p className="text-xs text-muted-foreground">Sem etapa marcada, entram leads de todas as etapas.</p>
                  </fieldset>
                  <Field label="Tags" htmlFor="vox-wizard-tags">
                    <ChipsInput id="vox-wizard-tags" label="Tags" value={form.crm.tags} placeholder="Digite e tecle Enter" onChange={(tags) => update({ crm: { ...form.crm, tags } })} />
                  </Field>
                  <Field label="Convênios" htmlFor="vox-wizard-convenios">
                    <ChipsInput id="vox-wizard-convenios" label="Convênios" value={form.crm.convenios} placeholder="Ex.: Paraipaba" onChange={(convenios) => update({ crm: { ...form.crm, convenios } })} />
                  </Field>
                </div>
              )}

              {form.sourceType && (
                <>
                  <Coverage required={requiredVariables} available={availableVariables} />
                  <AudienceSummary preview={preview.data} loading={preview.isFetching} error={preview.error} />
                </>
              )}
            </div>
          )}

          {resources.isSuccess && step === 2 && (
            <div className="space-y-5">
              <Field label="Ligações ao mesmo tempo" htmlFor="vox-wizard-lines" hint={`A conta tem ${number.format(available)} ${available === 1 ? 'linha' : 'linhas'}. Campanhas rodando juntas dividem essas linhas.`}>
                <div className="flex items-center gap-3">
                  <input id="vox-wizard-lines" type="range" min={1} max={Math.max(1, available)} step={1} value={form.maxLines ?? 1} disabled={available < 1} className="w-full max-w-xs" onChange={(event) => update({ maxLines: Number(event.target.value) })} />
                  <span className="w-8 text-right font-medium tabular-nums">{available < 1 ? 0 : form.maxLines}</span>
                </div>
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Ligar a partir de" htmlFor="vox-wizard-start">
                  <Input id="vox-wizard-start" type="time" value={form.start} onChange={(event) => update({ start: event.target.value })} />
                </Field>
                <Field label="Parar às" htmlFor="vox-wizard-end">
                  <Input id="vox-wizard-end" type="time" value={form.end} onChange={(event) => update({ end: event.target.value })} />
                </Field>
              </div>
              {outsideBusinessHours && (
                <p className="flex items-center gap-2 text-sm text-amber-700 dark:text-amber-400">
                  <AlertTriangle aria-hidden="true" className="size-4" /> Ligações antes das 8h ou depois das 20h costumam gerar reclamação. O recomendado é das 9h às 18h.
                </p>
              )}
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Tentativas por contato" htmlFor="vox-wizard-attempts" hint="Se ninguém atender, a Vox tenta de novo até esse número de vezes.">
                  <select id="vox-wizard-attempts" className={selectClass} value={form.attempts} onChange={(event) => update({ attempts: Number(event.target.value) })}>
                    {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value === 1 ? '1 tentativa' : `${value} tentativas`}</option>)}
                  </select>
                </Field>
                <fieldset className="space-y-1.5" disabled={form.attempts === 1}>
                  <legend className="text-sm font-medium">Esperar entre tentativas</legend>
                  <div className="flex flex-wrap gap-2">
                    {INTERVALS.map(([value, label]) => (
                      <Button key={value} type="button" size="sm" variant={form.interval === value ? 'secondary' : 'outline'} aria-pressed={form.interval === value} onClick={() => update({ interval: value })}>{label}</Button>
                    ))}
                  </div>
                </fieldset>
              </div>
            </div>
          )}

          {resources.isSuccess && step === 3 && (
            <div className="space-y-5">
              <dl className="grid gap-x-4 gap-y-2 rounded-lg border px-4 py-3 text-sm sm:grid-cols-[10rem_1fr]">
                <dt className="text-muted-foreground">Campanha</dt><dd className="font-medium">{form.title.trim()}</dd>
                <dt className="text-muted-foreground">Roteiro</dt><dd>{scenarioTitle}</dd>
                <dt className="text-muted-foreground">Número</dt><dd>{phoneLabel?.label ? `${phoneLabel.label} · ${phoneLabel.number}` : phoneLabel?.number}</dd>
                <dt className="text-muted-foreground">Contatos</dt><dd><strong>{number.format(eligible)}</strong> {form.sourceType === 'rows' ? `da planilha ${form.sheet?.fileName}` : 'leads do LeadEngine'}</dd>
                <dt className="text-muted-foreground">Horário</dt><dd>das {form.start} às {form.end}</dd>
                <dt className="text-muted-foreground">Linhas</dt><dd>{form.maxLines} ao mesmo tempo</dd>
                <dt className="text-muted-foreground">Tentativas</dt><dd>{form.attempts === 1 ? '1 tentativa' : `${form.attempts} tentativas, com ${INTERVALS.find(([value]) => value === form.interval)?.[1] ?? `${form.interval} min`} de intervalo`}</dd>
              </dl>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">O que fazer agora</legend>
                {Object.entries(LAUNCH).map(([mode, option]) => (
                  <label key={mode} className={cn('flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5', form.launchMode === mode && 'border-primary')}>
                    <input type="radio" name="vox-launch" value={mode} className="mt-1" checked={form.launchMode === mode} onChange={() => update({ launchMode: mode })} />
                    <span>
                      <span className="block text-sm font-medium">{option.label}</span>
                      <span className="block text-xs text-muted-foreground">{option.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              {form.launchMode === 'schedule' && (
                <Field label="Começar em" htmlFor="vox-wizard-at">
                  <Input id="vox-wizard-at" type="datetime-local" className="max-w-xs" value={form.launchAt} onChange={(event) => update({ launchAt: event.target.value })} />
                </Field>
              )}
              {form.launchMode === 'now' && (
                <p className="text-sm text-muted-foreground">As ligações geram custo na Vox a partir do momento em que começarem.</p>
              )}
            </div>
          )}
        </div>

        <div className="sticky bottom-0 space-y-2 border-t bg-background px-4 py-3">
          {stepProblem && step > 0 && <p className="text-xs text-muted-foreground">{stepProblem}</p>}
          {submitError && <p role="alert" className="text-sm text-destructive">{submitError}</p>}
          <div className="flex items-center justify-between gap-2">
            <Button type="button" variant="ghost" onClick={() => (step === 0 ? close(false) : setStep(step - 1))} disabled={create.isPending}>
              {step === 0 ? <><X aria-hidden="true" /> Cancelar</> : 'Voltar'}
            </Button>
            {step < STEPS.length - 1 ? (
              <Button type="button" onClick={() => setStep(step + 1)} disabled={Boolean(stepProblem) || !resources.isSuccess}>Continuar</Button>
            ) : (
              <Button type="button" onClick={submit} disabled={Boolean(stepProblem) || create.isPending || available < 1}>
                {create.isPending ? 'Criando campanha…' : LAUNCH[form.launchMode].submit}
              </Button>
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

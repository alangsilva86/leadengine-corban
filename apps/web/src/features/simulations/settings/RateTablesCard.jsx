import { useCallback, useEffect, useId, useState } from 'react';
import { Loader2, Percent, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { CREDIT_SIMULATION_LIMITS } from '@ticketz/contracts';

import { EmptyState, ErrorState } from '@/components/page';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog.jsx';
import { Badge } from '@/components/ui/badge.jsx';
import { Button } from '@/components/ui/button.jsx';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { Switch } from '@/components/ui/switch.jsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

import { createRateTable, deleteRateTable, listRateTables, updateRateTable } from '../api.js';
import { formatRateBps, formatRateLabel, parseRateToBps, parseTermMonths } from '../lib/simulation.js';

const { minTermMonths, maxTermMonths, maxMonthlyRateBps } = CREDIT_SIMULATION_LIMITS;
const NAME_MAX = 120;

const emptyForm = () => ({ name: '', bank: '', rate: '', minTerm: '12', maxTerm: '96', isActive: true });

const toForm = (table) => ({
  name: table.name ?? '',
  bank: table.bank ?? '',
  rate: formatRateBps(table.monthlyRateBps) ?? '',
  minTerm: String(table.minTermMonths ?? ''),
  maxTerm: String(table.maxTermMonths ?? ''),
  isActive: table.isActive !== false,
});

/** Confere o formulário e devolve `{ errors, body }` (corpo da API em inteiros: pontos-base e meses). */
export const validateRateTableForm = (form) => {
  const errors = {};
  const name = form.name.trim();
  if (!name) errors.name = 'Informe o nome da tabela.';

  const monthlyRateBps = parseRateToBps(form.rate);
  if (monthlyRateBps === null) errors.rate = 'Informe a taxa mensal.';
  else if (monthlyRateBps === undefined) errors.rate = 'Informe a taxa em % ao mês com até 2 casas, como 1,80.';
  else if (monthlyRateBps > maxMonthlyRateBps) errors.rate = `A taxa máxima é ${formatRateBps(maxMonthlyRateBps)}% ao mês.`;

  const termError = `Use meses inteiros entre ${minTermMonths} e ${maxTermMonths}.`;
  const min = parseTermMonths(form.minTerm);
  const max = parseTermMonths(form.maxTerm);
  if (typeof min !== 'number' || min < minTermMonths || min > maxTermMonths) errors.minTerm = termError;
  if (typeof max !== 'number' || max < minTermMonths || max > maxTermMonths) errors.maxTerm = termError;
  if (!errors.minTerm && !errors.maxTerm && min > max) errors.maxTerm = 'O prazo máximo não pode ser menor que o mínimo.';

  if (Object.keys(errors).length > 0) return { errors, body: null };
  return {
    errors,
    body: { name, bank: form.bank.trim() || null, monthlyRateBps, minTermMonths: min, maxTermMonths: max, isActive: Boolean(form.isActive) },
  };
};

const FormField = ({ id, label, error = null, help = null, children }) => (
  <div className="min-w-0 space-y-1.5">
    <Label htmlFor={id}>{label}</Label>
    {children}
    {error ? (
      <p id={`${id}-error`} className="text-xs font-medium text-destructive">
        {error}
      </p>
    ) : help ? (
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        {help}
      </p>
    ) : null}
  </div>
);

/** Criar ou alterar uma tabela. `table` nulo = nova. */
const RateTableDialog = ({ open, table, onOpenChange, onSaved }) => {
  const baseId = useId();
  const [form, setForm] = useState(emptyForm);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);

  useEffect(() => {
    if (!open) return;
    setForm(table ? toForm(table) : emptyForm());
    setErrors({});
    setSaveError(null);
  }, [open, table]);

  const change = (key) => (event) => {
    const value = event.target.value;
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: null }));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    const { errors: found, body } = validateRateTableForm(form);
    setErrors(found);
    if (!body) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = table ? await updateRateTable(table.id, body) : await createRateTable(body);
      onSaved(saved, { created: !table });
    } catch (error) {
      if (error?.payload?.error?.code === 'RATE_TABLE_NAME_TAKEN') {
        setErrors((current) => ({ ...current, name: 'Já existe uma tabela com este nome.' }));
      } else {
        setSaveError(getFriendlyErrorMessage(error, 'Não foi possível salvar a tabela.'));
      }
    } finally {
      setSaving(false);
    }
  };

  const field = (key) => `${baseId}-${key}`;
  const described = (key, help) => (errors[key] ? `${field(key)}-error` : help ? `${field(key)}-help` : undefined);

  return (
    <Dialog open={open} onOpenChange={(next) => (saving ? undefined : onOpenChange(next))}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{table ? 'Alterar tabela de taxa' : 'Nova tabela de taxa'}</DialogTitle>
          <DialogDescription>
            A taxa é só a de juros, ao mês. Simulações já salvas não mudam quando a tabela é alterada.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <FormField id={field('name')} label="Nome" error={errors.name}>
            <Input
              id={field('name')}
              value={form.name}
              maxLength={NAME_MAX}
              autoComplete="off"
              placeholder="Ex.: Tabela normal"
              disabled={saving}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={described('name')}
              onChange={change('name')}
            />
          </FormField>
          <FormField id={field('bank')} label="Banco (opcional)">
            <Input id={field('bank')} value={form.bank} maxLength={NAME_MAX} autoComplete="off" disabled={saving} onChange={change('bank')} />
          </FormField>
          <FormField id={field('rate')} label="Taxa (% ao mês)" error={errors.rate} help="Com até 2 casas, como 1,80.">
            <Input
              id={field('rate')}
              value={form.rate}
              inputMode="decimal"
              autoComplete="off"
              placeholder="1,80"
              disabled={saving}
              aria-invalid={Boolean(errors.rate)}
              aria-describedby={described('rate', true)}
              onChange={change('rate')}
              className="w-32 tabular-nums"
            />
          </FormField>
          <div className="grid grid-cols-2 gap-4">
            <FormField id={field('minTerm')} label="Prazo mínimo (meses)" error={errors.minTerm}>
              <Input
                id={field('minTerm')}
                value={form.minTerm}
                inputMode="numeric"
                autoComplete="off"
                disabled={saving}
                aria-invalid={Boolean(errors.minTerm)}
                aria-describedby={described('minTerm')}
                onChange={change('minTerm')}
                className="tabular-nums"
              />
            </FormField>
            <FormField id={field('maxTerm')} label="Prazo máximo (meses)" error={errors.maxTerm}>
              <Input
                id={field('maxTerm')}
                value={form.maxTerm}
                inputMode="numeric"
                autoComplete="off"
                disabled={saving}
                aria-invalid={Boolean(errors.maxTerm)}
                aria-describedby={described('maxTerm')}
                onChange={change('maxTerm')}
                className="tabular-nums"
              />
            </FormField>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              id={field('active')}
              checked={form.isActive}
              disabled={saving}
              onCheckedChange={(checked) => setForm((current) => ({ ...current, isActive: checked }))}
            />
            <Label htmlFor={field('active')}>Ativa: aparece para os atendentes ao simular</Label>
          </div>
          {saveError ? (
            <p className="text-sm text-destructive" role="alert">
              {saveError}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
              {table ? 'Salvar alterações' : 'Criar tabela'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR');

/**
 * Configurações → Margens (só administradores): tabelas de taxa usadas na simulação de crédito.
 * Lista simples mantida à mão — nome, banco, taxa mensal, prazo mínimo e máximo, ativa. Sem integração com banco.
 */
const RateTablesCard = () => {
  const [state, setState] = useState({ status: 'loading', items: [], error: null });
  const [editing, setEditing] = useState(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState(null);

  const load = useCallback(async () => {
    setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      setState({ status: 'ready', items: (await listRateTables()).sort(byName), error: null });
    } catch (error) {
      setState({ status: 'error', items: [], error });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const upsert = (table) =>
    setState((current) => ({
      status: 'ready',
      error: null,
      items: [table, ...current.items.filter((item) => item.id !== table.id)].sort(byName),
    }));

  const handleToggle = async (table, isActive) => {
    setTogglingId(table.id);
    try {
      upsert(await updateRateTable(table.id, { isActive }));
      toast.success(isActive ? 'Tabela ativada.' : 'Tabela desativada.');
    } catch (error) {
      toast.error('Não foi possível alterar a tabela', { description: getFriendlyErrorMessage(error) });
    } finally {
      setTogglingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteRateTable(deleteTarget.id);
      setState((current) => ({ ...current, items: current.items.filter((item) => item.id !== deleteTarget.id) }));
      toast.success('Tabela apagada.');
      setDeleteTarget(null);
    } catch (error) {
      toast.error('Não foi possível apagar a tabela', { description: getFriendlyErrorMessage(error) });
    } finally {
      setDeleting(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setDialogOpen(true);
  };

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div className="min-w-0 space-y-1.5">
          <CardTitle>Tabelas de taxa da simulação</CardTitle>
          <CardDescription>
            O atendente escolhe uma destas tabelas (ou digita a taxa) ao simular o empréstimo consignado no cartão de margem.
            São mantidas por você: não há consulta ao banco.
          </CardDescription>
        </div>
        <Button type="button" size="sm" onClick={openCreate}>
          <Plus aria-hidden="true" />
          Nova tabela
        </Button>
      </CardHeader>
      <CardContent>
        {state.status === 'loading' ? (
          <div className="space-y-2" aria-busy="true" aria-label="Carregando tabelas de taxa">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : state.status === 'error' ? (
          <ErrorState size="compact" title="Não foi possível carregar as tabelas de taxa" error={state.error} onRetry={() => void load()} />
        ) : state.items.length === 0 ? (
          <EmptyState
            size="compact"
            icon={Percent}
            title="Nenhuma tabela de taxa"
            description="Sem tabela, o atendente digita a taxa em cada simulação. Crie a primeira para padronizar."
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nome</TableHead>
                  <TableHead>Banco</TableHead>
                  <TableHead>Taxa</TableHead>
                  <TableHead>Prazo</TableHead>
                  <TableHead>Situação</TableHead>
                  <TableHead>
                    <span className="sr-only">Ações</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.items.map((table) => (
                  <TableRow key={table.id}>
                    <TableCell className="font-medium text-foreground">{table.name}</TableCell>
                    <TableCell>{table.bank || <span className="text-muted-foreground">—</span>}</TableCell>
                    <TableCell className="tabular-nums">{formatRateLabel(table.monthlyRateBps)}</TableCell>
                    <TableCell className="tabular-nums">
                      {table.minTermMonths}–{table.maxTermMonths} meses
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Switch
                          checked={table.isActive !== false}
                          disabled={togglingId === table.id}
                          aria-label={`Tabela ${table.name} ativa`}
                          onCheckedChange={(checked) => void handleToggle(table, checked)}
                        />
                        <Badge variant={table.isActive !== false ? 'success' : 'secondary'}>{table.isActive !== false ? 'Ativa' : 'Desativada'}</Badge>
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Alterar a tabela ${table.name}`}
                          onClick={() => {
                            setEditing(table);
                            setDialogOpen(true);
                          }}
                        >
                          Alterar
                        </Button>
                        <Button type="button" variant="ghost" size="sm" aria-label={`Apagar a tabela ${table.name}`} onClick={() => setDeleteTarget(table)}>
                          Apagar
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      <RateTableDialog
        open={dialogOpen}
        table={editing}
        onOpenChange={setDialogOpen}
        onSaved={(table, { created }) => {
          upsert(table);
          setDialogOpen(false);
          toast.success(created ? 'Tabela criada.' : 'Tabela alterada.');
        }}
      />

      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(open) => (!open && !deleting ? setDeleteTarget(null) : undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Apagar a tabela {deleteTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Ela deixa de aparecer para os atendentes. As simulações já feitas com ela continuam no histórico, com o nome e a
              taxa da época. Para só tirar de uso por um tempo, desative em vez de apagar.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancelar</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => void handleDelete()} disabled={deleting}>
              {deleting ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
              Apagar tabela
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
};

export default RateTablesCard;

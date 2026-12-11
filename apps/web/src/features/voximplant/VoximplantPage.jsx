import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Settings2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/features/auth/AuthProvider.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { readConnection, saveConnection } from './vox-api';
import { VoxCampaigns } from './VoxCampaigns';
import { VoxCalls } from './VoxCalls';
import { NewCampaignWizard } from './NewCampaignWizard';
import { VoxScenarios } from './VoxScenarios';
import { VoxStats } from './VoxStats';

const CONNECTION_FIELDS = ['accountName', 'apiHost', 'token'];
const FIELD_IDS = { accountName: 'vox-account', apiHost: 'vox-host', token: 'vox-token' };

function fieldProps(field, errors) {
  const id = FIELD_IDS[field];
  return errors[field]
    ? { 'aria-invalid': true, 'aria-describedby': `${id}-message`, className: 'border-destructive' }
    : { 'aria-describedby': `${id}-message` };
}

function FieldMessage({ id, error, hint }) {
  if (error) return <p id={`${id}-message`} className="text-xs text-destructive">{error}</p>;
  return hint ? <p id={`${id}-message`} className="text-xs text-muted-foreground">{hint}</p> : null;
}

function ConnectionForm({ connection, onSaved, onCancel }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const locked = useRef(false);

  async function submit(event) {
    event.preventDefault();
    if (locked.current) return;
    locked.current = true;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError(null);
    setFieldErrors({});
    setSaving(true);
    try {
      const data = await saveConnection(Object.fromEntries(fields));
      form.reset();
      onSaved(data);
    } catch (failure) {
      const issues = failure?.payload?.error?.details?.errors;
      const byField = Array.isArray(issues)
        ? Object.fromEntries(issues.filter((issue) => CONNECTION_FIELDS.includes(issue.field)).map((issue) => [issue.field, issue.message]))
        : {};
      setFieldErrors(byField);
      setError(Object.keys(byField).length ? 'Revise os campos destacados.' : getFriendlyErrorMessage(failure));
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{connection ? 'Atualizar conexão' : 'Conectar conta da Voximplant Kit'}</CardTitle>
        <CardDescription>
          Na Voximplant Kit, abra Administração → Segurança → Tokens de API e copie os dados da sua conta.
          {' '}<a className="underline underline-offset-2" href="https://kit.voximplant.com/" target="_blank" rel="noreferrer">Abrir Voximplant Kit</a>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} autoComplete="off" className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="vox-account">Nome da conta</Label>
            <Input id="vox-account" name="accountName" placeholder="Ex.: fator" defaultValue={connection?.accountName} maxLength={300} required disabled={saving} {...fieldProps('accountName', fieldErrors)} />
            <FieldMessage id="vox-account" error={fieldErrors.accountName} hint="O “Account name” da Kit (o começo do endereço do painel)." />
          </div>
          <div className="space-y-2">
            <Label htmlFor="vox-host">Servidor da API</Label>
            <Input id="vox-host" name="apiHost" defaultValue={connection?.apiHost ?? 'kitapi-br.voximplant.com'} maxLength={300} required disabled={saving} {...fieldProps('apiHost', fieldErrors)} />
            <FieldMessage id="vox-host" error={fieldErrors.apiHost} hint="O “API host” da Kit, por exemplo kitapi-br.voximplant.com." />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="vox-token">Token de API</Label>
            <Input id="vox-token" name="token" type="password" autoComplete="new-password" maxLength={4096} required disabled={saving} {...fieldProps('token', fieldErrors)} />
            <FieldMessage id="vox-token" error={fieldErrors.token} hint="Na Kit: Administração → Segurança → Tokens de API." />
          </div>
          {error && <p role="alert" className="text-sm text-destructive sm:col-span-2">{error}</p>}
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button type="submit" disabled={saving}>{saving ? 'Validando conexão…' : 'Validar e salvar'}</Button>
            {connection && <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>Cancelar</Button>}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function VoxDashboard({ connection, tenantKey, canManage }) {
  const [campaign, setCampaign] = useState(null);
  const [tab, setTab] = useState('overview');
  const [creating, setCreating] = useState(false);
  const [openScenarioId, setOpenScenarioId] = useState(null);
  const history = useRef(null);
  const select = (item) => {
    setCampaign(item);
    history.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };
  const editScenario = (id) => {
    setCreating(false);
    setOpenScenarioId(id);
    setTab('scenarios');
  };

  return (
    <Tabs value={tab} onValueChange={setTab} className="gap-4">
      <TabsList className="w-full max-w-xs">
        <TabsTrigger value="overview">Visão geral</TabsTrigger>
        <TabsTrigger value="scenarios">Roteiros</TabsTrigger>
      </TabsList>
      <TabsContent value="overview" className="space-y-5">
        <VoxStats connection={connection} tenantKey={tenantKey} campaign={campaign} onSelectCampaign={setCampaign} />
        <VoxCampaigns revision={connection.revision} tenantKey={tenantKey} canManage={canManage} onSelect={select} onCreate={() => setCreating(true)} />
        <section aria-label="Histórico de ligações" ref={history} className="scroll-mt-4">
          <VoxCalls connection={connection} tenantKey={tenantKey} campaign={campaign} onClearCampaign={() => setCampaign(null)} />
        </section>
      </TabsContent>
      <TabsContent value="scenarios">
        <VoxScenarios connection={connection} tenantKey={tenantKey} canManage={canManage} openScenarioId={openScenarioId} onOpenScenario={setOpenScenarioId} />
      </TabsContent>
      {canManage && (
        <NewCampaignWizard open={creating} onOpenChange={setCreating} connection={connection} tenantKey={tenantKey} onEditScenario={editScenario} />
      )}
    </Tabs>
  );
}

export default function VoximplantPage() {
  const { user } = useAuth();
  const canManage = user?.role === 'ADMIN';
  const canView = canManage || user?.role === 'SUPERVISOR';
  const tenantKey = user?.tenantId ?? user?.id;
  const queryClient = useQueryClient();
  const connectionKey = ['voximplant', tenantKey, 'connection'];
  const [editing, setEditing] = useState(false);
  const query = useQuery({ queryKey: connectionKey, queryFn: ({ signal }) => readConnection(signal), enabled: canView, retry: false });
  const connection = query.data?.connection;

  function onSaved(data) {
    queryClient.removeQueries({ queryKey: ['voximplant', tenantKey, 'campaigns'] });
    queryClient.removeQueries({ queryKey: ['voximplant', tenantKey, 'calls'] });
    queryClient.setQueryData(connectionKey, data);
    setEditing(false);
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Voximplant Kit</h1>
          <p className="mt-1 text-sm text-muted-foreground">Campanhas de ligação, histórico e custos.</p>
        </div>
        {connection && canManage && !editing && (
          <Button variant="outline" onClick={() => setEditing(true)}><Settings2 aria-hidden="true" /> Editar conexão</Button>
        )}
      </header>
      {!canView && <p className="text-sm text-muted-foreground">Esta área está disponível para administradores e supervisores.</p>}
      {canView && query.isPending && <p role="status" className="text-sm text-muted-foreground">Carregando conexão…</p>}
      {query.isError && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(query.error)}</p>
          <Button variant="outline" onClick={() => query.refetch()}>Tentar novamente</Button>
        </div>
      )}
      {query.isSuccess && !connection && !canManage && (
        <p className="text-sm text-muted-foreground">Peça a um administrador para conectar a conta da Voximplant Kit.</p>
      )}
      {query.isSuccess && canManage && (!connection || editing) && (
        <ConnectionForm connection={connection} onSaved={onSaved} onCancel={() => setEditing(false)} />
      )}
      {connection && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-4 py-2.5 text-sm">
            <span className="flex items-center gap-2 font-medium"><CheckCircle2 aria-hidden="true" className="size-4 text-emerald-600 dark:text-emerald-400" /> Conta vinculada</span>
            <span className="break-all text-muted-foreground">{connection.accountName} · {connection.currency}</span>
          </div>
          <VoxDashboard key={connection.revision} connection={connection} tenantKey={tenantKey} canManage={canManage} />
        </>
      )}
    </div>
  );
}

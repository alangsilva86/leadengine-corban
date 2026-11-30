import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Copy, KeyRound, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';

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
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table.jsx';
import { useClipboard } from '@/hooks/use-clipboard.js';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

import { createMargensCredential, listMargensCredentials, revokeMargensCredential } from '../credentialsApi.js';
import { formatDay, formatDayTime } from '../lib/margins.js';

const LABEL_MAX = 120;

/** O segredo recém-criado: aparece uma única vez, com aviso e botão de copiar. */
const NewSecretPanel = ({ credential, onDismiss }) => {
  const clipboard = useClipboard();
  return (
    <div
      role="alert"
      aria-labelledby="margens-secret-title"
      className="space-y-3 rounded-md border border-border bg-warning-soft px-4 py-3 text-warning-soft-foreground"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="space-y-0.5">
          <p id="margens-secret-title" className="text-sm font-medium">
            Copie o segredo agora: ele não será mostrado de novo
          </p>
          <p className="text-xs">
            O LeadEngine não guarda o segredo em forma legível. Se ele se perder, revogue esta credencial e crie outra.
          </p>
        </div>
      </div>
      <dl className="space-y-2 rounded-md bg-surface px-3 py-2.5 text-foreground">
        <div className="space-y-0.5">
          <dt className="text-xs text-muted-foreground">Identificador</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <code className="font-mono text-sm [overflow-wrap:anywhere]">{credential.keyId}</code>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => clipboard.copy(credential.keyId, { successMessage: 'Identificador copiado.' })}
            >
              <Copy aria-hidden="true" />
              Copiar identificador
            </Button>
          </dd>
        </div>
        <div className="space-y-0.5">
          <dt className="text-xs text-muted-foreground">Segredo</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <code className="font-mono text-sm [overflow-wrap:anywhere]" data-testid="margens-secret">
              {credential.secret}
            </code>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => clipboard.copy(credential.secret, { successMessage: 'Segredo copiado.' })}
            >
              <Copy aria-hidden="true" />
              Copiar segredo
            </Button>
          </dd>
        </div>
      </dl>
      <Button type="button" variant="outline" size="sm" onClick={onDismiss}>
        Já copiei, ocultar o segredo
      </Button>
    </div>
  );
};

const CredentialStatus = ({ credential }) => {
  if (credential.revokedAt || credential.active === false) {
    const date = formatDay(credential.revokedAt);
    return <Badge variant="secondary">{date ? `Revogada em ${date}` : 'Revogada'}</Badge>;
  }
  return <Badge variant="success">Ativa</Badge>;
};

/**
 * Configurações → Margens (só administradores): credenciais com que o Margens assina o que envia ao LeadEngine.
 * Criar (segredo exibido uma única vez), listar e revogar com confirmação.
 */
const MargensSettingsTab = () => {
  const [state, setState] = useState({ status: 'loading', items: [], error: null });
  const [label, setLabel] = useState('');
  const [labelError, setLabelError] = useState(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);
  const [created, setCreated] = useState(null);
  const [revokeTarget, setRevokeTarget] = useState(null);
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const items = await listMargensCredentials();
      setState({ status: 'ready', items, error: null });
    } catch (error) {
      setState((current) => (silent ? current : { status: 'error', items: [], error }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (event) => {
    event.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) {
      setLabelError('Informe um rótulo para identificar a credencial.');
      return;
    }
    setLabelError(null);
    setCreateError(null);
    setCreating(true);
    try {
      const credential = await createMargensCredential({ label: trimmed });
      if (!credential?.secret) {
        throw new Error('A credencial foi criada, mas o servidor não devolveu o segredo. Revogue-a e crie outra.');
      }
      setCreated(credential);
      setLabel('');
      // A lista nunca recebe o segredo: só os dados públicos da credencial.
      const { secret: _secret, ...publicFields } = credential;
      setState((current) => ({
        status: 'ready',
        error: null,
        items: [publicFields, ...current.items.filter((item) => item.id !== publicFields.id)],
      }));
    } catch (error) {
      setCreateError(getFriendlyErrorMessage(error, 'Não foi possível criar a credencial.'));
      void load({ silent: true });
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      const revoked = await revokeMargensCredential(revokeTarget.id);
      const revokedAt = revoked?.revokedAt ?? new Date().toISOString();
      setState((current) => ({
        ...current,
        items: current.items.map((item) => (item.id === revokeTarget.id ? { ...item, ...revoked, revokedAt, active: false } : item)),
      }));
      if (created?.id === revokeTarget.id) setCreated(null);
      toast.success('Credencial revogada.');
      setRevokeTarget(null);
    } catch (error) {
      toast.error('Não foi possível revogar a credencial', { description: getFriendlyErrorMessage(error) });
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Integração com o Margens</CardTitle>
          <CardDescription>
            O Margens encaminha leads com o vínculo e a margem consignável já lidos. Cada envio é assinado com uma
            credencial criada aqui: cadastre o identificador e o segredo no Margens para ligar a integração.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={handleCreate} className="flex flex-col gap-2 sm:flex-row sm:items-start" noValidate>
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="margens-credential-label">Rótulo da nova credencial</Label>
              <Input
                id="margens-credential-label"
                value={label}
                maxLength={LABEL_MAX}
                autoComplete="off"
                placeholder="Ex.: Margens produção"
                disabled={creating}
                aria-invalid={Boolean(labelError)}
                aria-describedby={labelError ? 'margens-credential-label-error' : 'margens-credential-label-help'}
                onChange={(event) => {
                  setLabel(event.target.value);
                  setLabelError(null);
                }}
              />
              {labelError ? (
                <p id="margens-credential-label-error" className="text-xs font-medium text-destructive">
                  {labelError}
                </p>
              ) : (
                <p id="margens-credential-label-help" className="text-xs text-muted-foreground">
                  Um nome para reconhecer onde a credencial está em uso.
                </p>
              )}
            </div>
            <Button type="submit" className="sm:mt-[1.625rem]" disabled={creating}>
              {creating ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
              {creating ? 'Criando…' : 'Criar credencial'}
            </Button>
          </form>
          {createError ? (
            <p className="text-sm text-destructive" role="alert">
              {createError}
            </p>
          ) : null}
          {created ? <NewSecretPanel credential={created} onDismiss={() => setCreated(null)} /> : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Credenciais</CardTitle>
          <CardDescription>
            Pode haver mais de uma ativa, para trocar a chave sem parar a integração. Revogar vale na hora.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {state.status === 'loading' ? (
            <div className="space-y-2" aria-busy="true" aria-label="Carregando credenciais">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : state.status === 'error' ? (
            <ErrorState
              size="compact"
              title="Não foi possível carregar as credenciais"
              error={state.error}
              onRetry={() => void load()}
            />
          ) : state.items.length === 0 ? (
            <EmptyState
              size="compact"
              icon={KeyRound}
              title="Nenhuma credencial criada"
              description="Crie a primeira credencial acima para o Margens começar a encaminhar leads."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Rótulo</TableHead>
                    <TableHead>Identificador</TableHead>
                    <TableHead>Criada em</TableHead>
                    <TableHead>Último uso</TableHead>
                    <TableHead>Situação</TableHead>
                    <TableHead>
                      <span className="sr-only">Ações</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {state.items.map((credential) => {
                    const revoked = Boolean(credential.revokedAt) || credential.active === false;
                    return (
                      <TableRow key={credential.id}>
                        <TableCell className="font-medium text-foreground">{credential.label || 'Sem rótulo'}</TableCell>
                        <TableCell>
                          <code className="font-mono text-xs">{credential.keyId}</code>
                        </TableCell>
                        <TableCell className="tabular-nums">{formatDay(credential.createdAt) ?? '—'}</TableCell>
                        <TableCell className="tabular-nums">
                          {formatDayTime(credential.lastUsedAt) ?? <span className="text-muted-foreground">Nunca usada</span>}
                        </TableCell>
                        <TableCell>
                          <CredentialStatus credential={credential} />
                        </TableCell>
                        <TableCell className="text-right">
                          {revoked ? null : (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Revogar a credencial ${credential.label || credential.keyId}`}
                              onClick={() => setRevokeTarget(credential)}
                            >
                              Revogar
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={Boolean(revokeTarget)} onOpenChange={(open) => (!open && !revoking ? setRevokeTarget(null) : undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revogar a credencial {revokeTarget?.label || revokeTarget?.keyId}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>
                  O Margens deixa de conseguir enviar leads, margens e avisos de não contato com esta credencial na mesma
                  hora.
                </p>
                <p className="font-medium text-foreground">
                  Não dá para desfazer: para voltar a integrar, crie outra credencial e cadastre no Margens.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>Cancelar</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => void handleRevoke()} disabled={revoking}>
              {revoking ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
              Revogar credencial
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default MargensSettingsTab;

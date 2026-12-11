import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { campaignAction, readCampaigns } from './vox-api';

const ACTIONS = { start: 'Iniciar', pause: 'Pausar', resume: 'Retomar' };
const STATUS = {
  ongoing: 'Em andamento', started: 'Em andamento', scheduled: 'Agendada', draft: 'Rascunho',
  paused: 'Pausada', completed: 'Concluída', processing: 'Em processamento', ready: 'Pronta',
  canceled: 'Cancelada', cancelled: 'Cancelada', error: 'Erro',
};

export function VoxCampaigns({ revision, tenantKey, canManage, onSelect, onCreate }) {
  const queryClient = useQueryClient();
  const [family, setFamily] = useState('dialer');
  const [page, setPage] = useState(1);
  const [term, setTerm] = useState('');
  const [title, setTitle] = useState('');
  const [choice, setChoice] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const queryPrefix = ['voximplant', tenantKey, 'campaigns', revision];
  const query = useQuery({
    queryKey: [...queryPrefix, family, page, title],
    queryFn: ({ signal }) => readCampaigns({ revision, family, page, title }, signal),
    retry: false,
  });

  // Contas antigas só têm campanhas automatizadas legadas: se a primeira busca do discador vier vazia, mostra essas.
  const autoSwitched = useRef(false);
  useEffect(() => {
    if (autoSwitched.current || family !== 'dialer' || page !== 1 || title || !query.isSuccess) return;
    autoSwitched.current = true;
    if (query.data.items.length === 0) setFamily('automated');
  }, [family, page, title, query.isSuccess, query.data]);

  const action = useMutation({
    mutationFn: campaignAction,
    retry: false,
    onSuccess: ({ status }) => setFeedback({ message: status ? `Estado na Vox: ${STATUS[status] ?? status}.` : 'A Vox confirmou a solicitação.' }),
    onError: (error) => setFeedback({ message: getFriendlyErrorMessage(error), error: true }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryPrefix }),
  });

  function confirm() {
    if (!choice || action.isPending) return;
    setFeedback(null);
    action.mutate({ family, revision, id: choice.campaign.id, action: choice.action, expectedStatus: choice.campaign.status });
    setChoice(null);
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle>Campanhas</CardTitle>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => query.refetch()} disabled={query.isFetching || action.isPending}>
            <RefreshCw aria-hidden="true" className={query.isFetching ? 'animate-spin' : undefined} /> Atualizar
          </Button>
          {canManage && onCreate && (
            <Button size="sm" onClick={onCreate}><Plus aria-hidden="true" /> Nova campanha</Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
          event.preventDefault();
          setTitle(term.trim());
          setPage(1);
        }}>
          <div className="space-y-2">
            <Label htmlFor="vox-campaign-family">Tipo de campanha</Label>
            <select id="vox-campaign-family" className="h-9 rounded-md border border-input bg-background px-3 text-sm" value={family} onChange={(event) => {
              autoSwitched.current = true;
              setFamily(event.target.value);
              setPage(1);
              setFeedback(null);
            }} disabled={action.isPending}>
              <option value="dialer">Campanhas atuais</option>
              <option value="automated">Automatizadas legadas</option>
              <option value="agent">PDS legadas</option>
            </select>
          </div>
          <div className="min-w-48 flex-1 space-y-2">
            <Label htmlFor="vox-campaign-term">Nome da campanha</Label>
            <Input id="vox-campaign-term" value={term} maxLength={150} onChange={(event) => setTerm(event.target.value)} />
          </div>
          <Button type="submit" variant="secondary" disabled={action.isPending}>Buscar</Button>
        </form>
        {query.isPending && <p role="status" className="text-sm text-muted-foreground">Consultando campanhas na Vox…</p>}
        {query.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(query.error)}</p>}
        {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-sm text-destructive' : 'text-sm'}>{feedback.message}</p>}
        {query.data?.items.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma campanha encontrada neste filtro.</p>}
        {!!query.data?.items.length && (
          <Table>
            <TableHeader><TableRow><TableHead>Campanha</TableHead><TableHead>Estado</TableHead><TableHead>Ações</TableHead></TableRow></TableHeader>
            <TableBody>
              {query.data.items.map((campaign) => (
                <TableRow key={campaign.id}>
                  <TableCell>
                    <div className="max-w-sm whitespace-normal font-medium">{campaign.name}</div>
                    <div className="text-xs text-muted-foreground">#{campaign.id} · {campaign.kind === 'operator' ? 'Com operador' : 'Automatizada'}</div>
                  </TableCell>
                  <TableCell><Badge variant="secondary">{STATUS[campaign.status] ?? campaign.status}</Badge></TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="ghost" onClick={() => onSelect({ ...campaign, family })}>Ver ligações</Button>
                      {canManage && !query.isError && campaign.actions.map((name) => (
                        <Button key={name} size="sm" variant="outline" disabled={action.isPending || query.isFetching} onClick={() => setChoice({ campaign, action: name })}>
                          {ACTIONS[name]}
                        </Button>
                      ))}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {(query.data?.hasNext || page > 1) && (
          <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
            <Button variant="outline" size="sm" disabled={page === 1 || action.isPending} onClick={() => setPage((value) => value - 1)}>Anterior</Button>
            <span>Página {page}</span>
            <Button variant="outline" size="sm" disabled={!query.data?.hasNext || action.isPending} onClick={() => setPage((value) => value + 1)}>Próxima</Button>
          </div>
        )}
      </CardContent>
      <AlertDialog open={Boolean(choice)} onOpenChange={(open) => { if (!open) setChoice(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{ACTIONS[choice?.action]} campanha?</AlertDialogTitle>
            <AlertDialogDescription>
              {choice?.action === 'pause'
                ? `A campanha “${choice.campaign.name}” ficará pausada na Voximplant Kit.`
                : `A campanha “${choice?.campaign.name}” poderá disparar ligações na Voximplant Kit e gerar custos.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={confirm}>Confirmar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

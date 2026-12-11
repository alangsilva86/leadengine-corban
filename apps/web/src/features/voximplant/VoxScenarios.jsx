import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { ScenarioEditor } from './ScenarioEditor';
import { duplicateScenario, readResources } from './vox-api';

const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

function DuplicateDialog({ scenario, onClose, onDone, revision }) {
  const [title, setTitle] = useState(() => (scenario ? `${scenario.title} (cópia)`.slice(0, 150) : ''));
  const duplicate = useMutation({ mutationFn: duplicateScenario, retry: false });
  async function submit(event) {
    event.preventDefault();
    if (duplicate.isPending || !title.trim()) return;
    try {
      const { id } = await duplicate.mutateAsync({ id: scenario.id, revision, title: title.trim() });
      toast.success('Roteiro duplicado. Ajuste os textos e publique.');
      onDone(id);
    } catch {
      // a mensagem aparece no formulário
    }
  }
  return (
    <Dialog open={Boolean(scenario)} onOpenChange={(open) => { if (!open && !duplicate.isPending) onClose(); }}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Duplicar roteiro</DialogTitle>
            <DialogDescription>A cópia começa igual a “{scenario?.title}”. Mudanças nela não afetam o original.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="vox-duplicate-title">Nome da cópia</Label>
            <Input id="vox-duplicate-title" value={title} maxLength={150} required onChange={(event) => setTitle(event.target.value)} />
          </div>
          {duplicate.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(duplicate.error)}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={duplicate.isPending}>Cancelar</Button>
            <Button type="submit" disabled={duplicate.isPending || !title.trim()}>{duplicate.isPending ? 'Duplicando…' : 'Duplicar'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function VoxScenarios({ connection, tenantKey, canManage, openScenarioId, onOpenScenario }) {
  const queryClient = useQueryClient();
  const { revision } = connection;
  const [duplicating, setDuplicating] = useState(null);
  const resources = useQuery({
    queryKey: ['voximplant', tenantKey, 'resources', revision],
    queryFn: ({ signal }) => readResources({ revision }, signal),
    retry: false,
  });

  if (openScenarioId) {
    return <ScenarioEditor key={openScenarioId} scenarioId={openScenarioId} connection={connection} tenantKey={tenantKey} canManage={canManage} onBack={() => onOpenScenario(null)} />;
  }

  const scenarios = resources.data?.scenarios ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Roteiros de ligação</CardTitle>
        <CardDescription>O que a ligação fala, as respostas que ela entende e as mensagens de WhatsApp enviadas depois.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {resources.isPending && <p role="status" className="text-sm text-muted-foreground">Carregando roteiros…</p>}
        {resources.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(resources.error)}</p>}
        {resources.isSuccess && !scenarios.length && <p className="text-sm text-muted-foreground">Nenhum roteiro na conta da Vox.</p>}
        {scenarios.length > 0 && (
          <Table>
            <TableHeader><TableRow><TableHead>Roteiro</TableHead><TableHead>Publicado</TableHead><TableHead className="text-right">Ações</TableHead></TableRow></TableHeader>
            <TableBody>
              {scenarios.map((scenario) => (
                <TableRow key={scenario.id}>
                  <TableCell className="max-w-md whitespace-normal">
                    <div className="font-medium">{scenario.title}</div>
                    {scenario.hasDraft && <Badge variant="secondary" className="mt-1">Rascunho não publicado</Badge>}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{scenario.publishedAt ? dateTime.format(new Date(scenario.publishedAt)) : 'Nunca'}</TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="outline" onClick={() => onOpenScenario(scenario.id)}>
                        <Pencil aria-hidden="true" /> {canManage ? 'Editar' : 'Ver'}
                      </Button>
                      {canManage && (
                        <Button size="sm" variant="ghost" onClick={() => setDuplicating(scenario)} aria-label={`Duplicar ${scenario.title}`}>
                          <Copy aria-hidden="true" /> Duplicar
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      {duplicating && (
        <DuplicateDialog
          scenario={duplicating}
          revision={revision}
          onClose={() => setDuplicating(null)}
          onDone={(id) => {
            setDuplicating(null);
            void queryClient.invalidateQueries({ queryKey: ['voximplant', tenantKey, 'resources'] });
            onOpenScenario(id);
          }}
        />
      )}
    </Card>
  );
}

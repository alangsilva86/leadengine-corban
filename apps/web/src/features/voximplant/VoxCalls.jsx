import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { readCalls } from './vox-api';
import { RESULT_LABELS as RESULT, STAGE_LABELS } from './vox-labels';

const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const number = new Intl.NumberFormat('pt-BR');
const ROWS_PER_PAGE = 25;

function inputDate(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function initialPeriod() {
  const today = new Date();
  const start = new Date(today);
  start.setDate(start.getDate() - 6);
  return { start: inputDate(start), end: inputDate(today) };
}

function clock(seconds) {
  const value = Math.round(seconds);
  const minutes = Math.floor(value / 60);
  if (minutes < 60) return `${minutes} min ${value % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function resultLabel(call) {
  if (call.processing) return 'Em processamento';
  return RESULT[call.result] ?? 'Outro resultado';
}

function stageLabel(call) {
  if (call.processing) return '—';
  return STAGE_LABELS[call.stage] ?? '—';
}

function exportCalls(calls, period, currency) {
  const decimal = new Intl.NumberFormat('pt-BR', { useGrouping: false, maximumFractionDigits: 6 });
  const headers = ['ID Vox', 'Data/hora UTC', 'Final do telefone', 'Resultado', 'Código Vox', 'Etapa em que parou', 'Tentativa', 'Quem desligou', 'Duração (s)', 'Custo', 'Moeda'];
  const rows = calls.map((call) => [
    call.id, call.startedAt, call.destination, resultLabel(call), call.result, stageLabel(call), call.attempt, call.hangupBy, call.durationSeconds,
    call.costMicros === null ? null : decimal.format(call.costMicros / 1_000_000), currency,
  ]);
  const cell = (value) => {
    const text = String(value ?? '');
    const escaped = /^[\s=+@-]/.test(text) ? `'${text}` : text;
    return `"${escaped.replaceAll('"', '""')}"`;
  };
  const csv = [headers, ...rows].map((row) => row.map(cell).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `vox-ligacoes-${period.start}-${period.end}.csv`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function CallsReport({ period, campaign, connection, tenantKey }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [batchLoading, setBatchLoading] = useState(false);
  const loading = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const { currency, revision } = connection;
  const queryKey = ['voximplant', tenantKey, 'calls', revision, period.start, period.end, campaign?.family, campaign?.id];
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null,
    queryFn: ({ pageParam, signal }) => readCalls({
      revision, cursor: pageParam,
      from: new Date(`${period.start}T00:00:00`).toISOString(),
      to: new Date(`${period.end}T23:59:59`).toISOString(),
      campaignId: campaign?.id, family: campaign?.family,
    }, signal),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const callsById = new Map();
  for (const batch of query.data?.pages ?? []) {
    for (const call of batch.items) callsById.set(call.id, call);
  }
  const calls = [...callsById.values()];
  const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const cost = (micros) => money.format(micros / 1_000_000);
  const busy = query.isFetching || batchLoading;
  const pageCount = Math.ceil(calls.length / ROWS_PER_PAGE);

  async function loadMore() {
    if (loading.current || busy || !query.hasNextPage) return;
    loading.current = true;
    setBatchLoading(true);
    try {
      for (let batch = 0; batch < 10 && mounted.current; batch += 1) {
        const result = await query.fetchNextPage({ cancelRefetch: false });
        if (result.isError || !result.hasNextPage) break;
      }
    } finally {
      loading.current = false;
      if (mounted.current) setBatchLoading(false);
    }
  }

  function refresh() {
    setPage(1);
    void queryClient.resetQueries({ queryKey, exact: true });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {query.isPending ? 'Consultando ligações na Vox…' : query.hasNextPage
            ? `${number.format(calls.length)} ligações carregadas. Ainda há registros no período.`
            : query.isSuccess ? `${number.format(calls.length)} ligações consultadas no período.` : 'Histórico de ligações da Vox.'}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={refresh} disabled={busy}>Atualizar histórico</Button>
          <Button size="sm" variant="outline" onClick={() => exportCalls(calls, period, currency)} disabled={!calls.length || busy}>
            <Download aria-hidden="true" /> Baixar CSV
          </Button>
        </div>
      </div>
      {query.error && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(query.error)}</p>}
      {query.isSuccess && !calls.length && <p className="text-sm text-muted-foreground">Nenhuma ligação encontrada neste período.</p>}
      {!!calls.length && (
        <>
          <Table>
            <TableHeader><TableRow><TableHead>Data e hora</TableHead><TableHead>Destino</TableHead><TableHead>Resultado</TableHead><TableHead>Etapa em que parou</TableHead><TableHead>Duração</TableHead><TableHead>Custo</TableHead></TableRow></TableHeader>
            <TableBody>
              {calls.slice((page - 1) * ROWS_PER_PAGE, page * ROWS_PER_PAGE).map((call) => (
                <TableRow key={call.id}>
                  <TableCell>{call.startedAt ? dateTime.format(new Date(call.startedAt)) : '—'}</TableCell>
                  <TableCell>{call.destination ?? '—'}</TableCell>
                  <TableCell>{resultLabel(call)}</TableCell>
                  <TableCell>{stageLabel(call)}</TableCell>
                  <TableCell>{call.durationSeconds === null ? '—' : clock(call.durationSeconds)}</TableCell>
                  <TableCell>{call.costMicros === null ? (call.processing ? 'Calculando' : 'Sem valor confirmado') : cost(call.costMicros)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {pageCount > 1 && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Anterior</Button>
                <span>Página {page} de {pageCount}</span>
                <Button size="sm" variant="outline" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>Próxima</Button>
              </div>
            )}
            {query.hasNextPage && <Button size="sm" variant="secondary" onClick={loadMore} disabled={busy}>{batchLoading ? 'Carregando ligações…' : 'Carregar mais ligações'}</Button>}
          </div>
        </>
      )}
    </div>
  );
}

export function VoxCalls({ connection, tenantKey, campaign, onClearCampaign }) {
  const [period, setPeriod] = useState(initialPeriod);
  const [draft, setDraft] = useState(period);
  const [error, setError] = useState(null);

  function apply(event) {
    event.preventDefault();
    const daySpan = (Date.parse(draft.end) - Date.parse(draft.start)) / 86_400_000;
    if (!Number.isFinite(daySpan) || daySpan < 0 || daySpan > 30) {
      setError('Escolha um período de até 31 dias.');
      return;
    }
    setError(null);
    setPeriod(draft);
  }

  return (
    <Card>
      <CardHeader><CardTitle>Histórico de ligações</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          {campaign ? <><span>Campanha <strong className="text-foreground">{campaign.name}</strong></span><Button size="sm" variant="ghost" onClick={onClearCampaign}>Remover filtro</Button></> : 'Todas as ligações de saída'}
        </div>
        <form className="flex flex-wrap items-end gap-3" onSubmit={apply}>
          <div className="space-y-2">
            <Label htmlFor="vox-history-from">Data inicial</Label>
            <Input id="vox-history-from" type="date" required value={draft.start} onChange={(event) => setDraft({ ...draft, start: event.target.value })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="vox-history-to">Data final</Label>
            <Input id="vox-history-to" type="date" required value={draft.end} onChange={(event) => setDraft({ ...draft, end: event.target.value })} />
          </div>
          <Button type="submit" variant="secondary">Aplicar período</Button>
          <span className="pb-2 text-xs text-muted-foreground">Horário local do navegador</span>
        </form>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <CallsReport key={[campaign?.family, campaign?.id, period.start, period.end].join(':')} period={period} campaign={campaign} connection={connection} tenantKey={tenantKey} />
      </CardContent>
    </Card>
  );
}

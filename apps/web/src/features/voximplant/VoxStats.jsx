import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { RefreshCw, Wallet } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { chartAxis, chartGrid, chartLegend, chartTooltip } from '@/components/dashboard/widgets/chart-theme';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { readAccount, readConnection, readStats, startSync } from './vox-api';
import { RESULT_LABELS, STAGE_LABELS } from './vox-labels';

const PERIODS = [
  { id: 'today', label: 'Hoje', days: 1 },
  { id: '7d', label: '7 dias', days: 7 },
  { id: '30d', label: '30 dias', days: 30 },
  { id: '90d', label: '90 dias', days: 90 },
];
const SYNC_ERRORS = {
  VOX_ACCESS_DENIED: 'a Vox recusou o token',
  VOX_RATE_LIMIT: 'a Vox limitou as consultas',
  VOX_TIMEOUT: 'a Vox demorou para responder',
  VOX_SECRET_UNAVAILABLE: 'a credencial salva não pôde ser aberta',
};
const number = new Intl.NumberFormat('pt-BR');
const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const shortDay = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'UTC' });

function periodRange(days) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return { from: start.toISOString(), to: new Date().toISOString() };
}

function clock(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const value = Math.round(seconds);
  if (value < 60) return `${value} s`;
  return `${Math.floor(value / 60)} min ${value % 60} s`;
}

function campaignLabel(row) {
  if (!row.id) return 'Fora de campanha';
  return row.title ?? `Campanha #${row.id} (não encontrada na Vox)`;
}

function Metric({ label, value, detail }) {
  return (
    <div className="space-y-1 rounded-lg border px-3 py-3">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums">{value}</dd>
      {detail && <dd className="text-xs text-muted-foreground">{detail}</dd>}
    </div>
  );
}

function SyncStatus({ connection, tenantKey }) {
  const queryClient = useQueryClient();
  const running = Boolean(connection.callsSyncLeaseUntil && Date.parse(connection.callsSyncLeaseUntil) > Date.now());
  const sync = useMutation({
    mutationFn: startSync,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['voximplant', tenantKey, 'connection'] }),
  });

  let text = 'Ainda não sincronizado. A primeira cópia traz os últimos 30 dias.';
  if (running || sync.isPending) text = 'Sincronizando ligações com a Vox…';
  else if (connection.callsSyncError) {
    text = `A última sincronização falhou: ${SYNC_ERRORS[connection.callsSyncError] ?? 'a Vox não respondeu como esperado'}.`;
  } else if (connection.callsSyncedAt) text = `Atualizado em ${dateTime.format(new Date(connection.callsSyncedAt))}. Sincroniza sozinho a cada 5 minutos.`;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <span role="status" className={connection.callsSyncError && !running ? 'text-destructive' : undefined}>{text}</span>
      <Button size="sm" variant="ghost" onClick={() => sync.mutate()} disabled={running || sync.isPending}>
        <RefreshCw aria-hidden="true" className={running || sync.isPending ? 'animate-spin' : undefined} /> Sincronizar agora
      </Button>
      {sync.isError && <span role="alert" className="w-full text-destructive">{getFriendlyErrorMessage(sync.error)}</span>}
    </div>
  );
}

/**
 * Onde cada ligação parou. As etapas depois do atendimento vêm do que o roteiro anota na ligação
 * (`confirmou_interesse`); sem a anotação, a ligação atendida conta como "desligou antes de responder".
 */
function StageFunnel({ stages, totals, cost }) {
  const calls = (stage) => stages.find((row) => row.stage === stage)?.calls ?? 0;
  const rows = stages.filter((row) => row.calls > 0 || row.stage !== 'answered');
  const largest = Math.max(1, ...rows.map((row) => row.calls));
  const answered = totals.answered;
  const accepted = calls('accepted');
  const annotated = accepted + calls('refused') + calls('no_response');
  return (
    <section aria-label="Onde as ligações param" className="space-y-2">
      <h3 className="text-sm font-medium">Onde as ligações param</h3>
      {answered > 0 && annotated > 0 && (
        <p className="text-sm text-muted-foreground">
          De {number.format(answered)} atendidas, <strong className="text-foreground">{number.format(accepted)} aceitaram</strong> ({percent.format(accepted / answered)})
          {accepted > 0 && totals.costMicros !== null ? <>. Custo por aceite: <strong className="text-foreground">{cost(Math.round(totals.costMicros / accepted))}</strong>.</> : '.'}
        </p>
      )}
      {answered > 0 && annotated === 0 && (
        <p className="text-sm text-muted-foreground">Nenhuma ligação do período trouxe a resposta anotada pelo roteiro, por isso as atendidas aparecem como “{STAGE_LABELS.hung_up}”.</p>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Etapa</TableHead><TableHead className="text-right">Ligações</TableHead><TableHead className="text-right">Parcela</TableHead>
            <TableHead className="text-right">Duração típica</TableHead><TableHead className="text-right">Custo</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.stage}>
              <TableCell>
                <span className="block">{STAGE_LABELS[row.stage] ?? row.stage}</span>
                <span aria-hidden="true" className="mt-1 block h-1.5 rounded-full bg-[var(--color-chart-1)]" style={{ width: `${Math.max(row.calls ? 2 : 0, (row.calls / largest) * 100)}%` }} />
              </TableCell>
              <TableCell className="text-right tabular-nums">{number.format(row.calls)}</TableCell>
              <TableCell className="text-right tabular-nums">{percent.format(row.calls / totals.calls)}</TableCell>
              <TableCell className="text-right tabular-nums">{row.calls ? clock(row.medianSeconds) : '—'}</TableCell>
              <TableCell className="text-right tabular-nums">{cost(row.costMicros)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

/** Mesma leitura (ligações, atendidas, aceites) por horário de Brasília ou por tentativa. */
function RateTable({ title, firstColumn, rows, label }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{firstColumn}</TableHead><TableHead className="text-right">Ligações</TableHead>
            <TableHead className="text-right">Atendidas</TableHead><TableHead className="text-right">Aceitaram</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={label(row)}>
              <TableCell>{label(row)}</TableCell>
              <TableCell className="text-right tabular-nums">{number.format(row.calls)}</TableCell>
              <TableCell className="text-right tabular-nums">{number.format(row.answered)} ({percent.format(row.answered / row.calls)})</TableCell>
              <TableCell className="text-right tabular-nums">{number.format(row.accepted)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function DailyChart({ days }) {
  const data = days.map((row) => ({
    day: shortDay.format(new Date(`${row.day}T00:00:00Z`)),
    atendidas: row.answered,
    outras: row.calls - row.answered,
  }));
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={data} barGap={2}>
        <CartesianGrid {...chartGrid} />
        <XAxis dataKey="day" {...chartAxis} />
        <YAxis allowDecimals={false} width={40} {...chartAxis} />
        <Tooltip {...chartTooltip} formatter={(value) => number.format(value)} />
        <Legend {...chartLegend} />
        <Bar dataKey="atendidas" stackId="calls" name="Atendidas" fill="var(--color-chart-1)" stroke="var(--color-card)" strokeWidth={2} />
        <Bar dataKey="outras" stackId="calls" name="Não atendidas" fill="var(--color-chart-5)" stroke="var(--color-card)" strokeWidth={2} radius={[4, 4, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function VoxStats({ connection, tenantKey, campaign, onSelectCampaign }) {
  const [periodId, setPeriodId] = useState('7d');
  const period = PERIODS.find((item) => item.id === periodId);
  const { revision, currency } = connection;
  const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const cost = (micros) => (micros === null || micros === undefined ? '—' : money.format(micros / 1_000_000));

  // Acompanha a sincronização em andamento (mesma chave da página: o estado é compartilhado).
  const running = Boolean(connection.callsSyncLeaseUntil && Date.parse(connection.callsSyncLeaseUntil) > Date.now());
  useQuery({
    queryKey: ['voximplant', tenantKey, 'connection'],
    queryFn: ({ signal }) => readConnection(signal),
    refetchInterval: running ? 4_000 : false,
    enabled: running,
  });

  const account = useQuery({
    queryKey: ['voximplant', tenantKey, 'account', revision],
    queryFn: ({ signal }) => readAccount({ revision }, signal),
    staleTime: 60_000,
    retry: false,
  });
  const stats = useQuery({
    queryKey: ['voximplant', tenantKey, 'stats', revision, periodId, campaign?.family, campaign?.id, connection.callsSyncedAt],
    queryFn: ({ signal }) => readStats({
      revision, ...periodRange(period.days), family: campaign?.family, campaignId: campaign?.id,
    }, signal),
    placeholderData: (previous) => previous,
    retry: false,
  });
  const data = stats.data;
  const totals = data?.totals;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle>Estatísticas de ligações</CardTitle>
          <CardDescription>
            {campaign ? <>Campanha <strong className="text-foreground">{campaign.name}</strong></> : 'Todas as ligações de saída da conta'}
          </CardDescription>
        </div>
        <div className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
          <Wallet aria-hidden="true" className="size-4 text-muted-foreground" />
          <span className="text-muted-foreground">Saldo na Vox</span>
          <strong className="tabular-nums">
            {account.isPending ? '…' : account.data?.balance === null || account.isError ? '—' : money.format(account.data.balance)}
          </strong>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Período">
          {PERIODS.map((item) => (
            <Button key={item.id} size="sm" variant={item.id === periodId ? 'secondary' : 'outline'} aria-pressed={item.id === periodId} onClick={() => setPeriodId(item.id)}>
              {item.label}
            </Button>
          ))}
        </div>
        <SyncStatus connection={connection} tenantKey={tenantKey} />
        {stats.isPending && <p role="status" className="text-sm text-muted-foreground">Calculando estatísticas…</p>}
        {stats.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(stats.error)}</p>}
        {totals && totals.calls === 0 && (
          <p className="text-sm text-muted-foreground">
            {connection.callsSyncedAt ? 'Nenhuma ligação neste período.' : 'As ligações aparecem aqui depois da primeira sincronização.'}
          </p>
        )}
        {totals && totals.calls > 0 && (
          <>
            <dl className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
              <Metric label="Ligações" value={number.format(totals.calls)} detail={`${number.format(totals.uniquePhones)} telefones diferentes`} />
              <Metric label="Atendidas" value={percent.format(totals.answerRate)} detail={`${number.format(totals.answered)} ligações`} />
              <Metric label="Caixa postal" value={number.format(totals.voicemail)} detail={percent.format(totals.voicemail / totals.calls)} />
              <Metric label="Sucesso no roteiro" value={number.format(totals.scenarioSuccess)} detail="Marcadas como sucesso pela URA" />
              <Metric label="Custo" value={cost(totals.costMicros)} detail={totals.pendingCost ? `${number.format(totals.pendingCost)} ainda em cálculo` : `${clock(totals.durationSeconds)} faladas`} />
              <Metric label="Custo por atendida" value={cost(totals.costPerAnsweredMicros)} detail={`Duração média ${clock(totals.avgAnsweredSeconds)}`} />
            </dl>
            {data.byDay.length > 1 && (
              <figure className="space-y-2">
                <figcaption className="text-sm font-medium">Ligações por dia</figcaption>
                <DailyChart days={data.byDay} />
                <details className="text-sm">
                  <summary className="cursor-pointer text-muted-foreground">Ver tabela por dia</summary>
                  <Table>
                    <TableHeader><TableRow><TableHead>Dia</TableHead><TableHead className="text-right">Ligações</TableHead><TableHead className="text-right">Atendidas</TableHead><TableHead className="text-right">Custo</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {data.byDay.map((row) => (
                        <TableRow key={row.day}>
                          <TableCell>{shortDay.format(new Date(`${row.day}T00:00:00Z`))}</TableCell>
                          <TableCell className="text-right tabular-nums">{number.format(row.calls)}</TableCell>
                          <TableCell className="text-right tabular-nums">{number.format(row.answered)}</TableCell>
                          <TableCell className="text-right tabular-nums">{cost(row.costMicros)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </details>
              </figure>
            )}
            {data.byStage?.length > 0 && <StageFunnel stages={data.byStage} totals={totals} cost={cost} />}
            {(data.byHour?.length > 0 || data.byAttempt?.length > 1) && (
              <div className="grid gap-4 lg:grid-cols-2">
                {data.byHour?.length > 0 && (
                  <RateTable title="Por horário" firstColumn="Hora (Brasília)" rows={data.byHour} label={(row) => `${String(row.hour).padStart(2, '0')}h`} />
                )}
                {data.byAttempt?.length > 1 && (
                  <RateTable title="Por tentativa" firstColumn="Tentativa" rows={data.byAttempt} label={(row) => (row.attempt ? `${row.attempt}ª` : 'Sem número')} />
                )}
              </div>
            )}
            <div className="grid gap-4 lg:grid-cols-2">
              {!campaign && (
                <section aria-label="Por campanha" className="space-y-2">
                  <h3 className="text-sm font-medium">Por campanha</h3>
                  <Table>
                    <TableHeader><TableRow><TableHead>Campanha</TableHead><TableHead className="text-right">Ligações</TableHead><TableHead className="text-right">Atendidas</TableHead><TableHead className="text-right">Custo</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {data.byCampaign.map((row) => (
                        <TableRow key={`${row.family}:${row.id}`}>
                          <TableCell className="max-w-56 whitespace-normal">
                            {row.id && row.title ? (
                              <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => onSelectCampaign({ family: row.family, id: row.id, name: row.title, status: row.status })}>
                                {campaignLabel(row)}
                              </button>
                            ) : <span className="text-muted-foreground">{campaignLabel(row)}</span>}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{number.format(row.calls)}</TableCell>
                          <TableCell className="text-right tabular-nums">{percent.format(row.answered / row.calls)}</TableCell>
                          <TableCell className="text-right tabular-nums">{cost(row.costMicros)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </section>
              )}
              <section aria-label="Por resultado" className="space-y-2">
                <h3 className="text-sm font-medium">Por resultado</h3>
                <Table>
                  <TableHeader><TableRow><TableHead>Resultado</TableHead><TableHead className="text-right">Ligações</TableHead><TableHead className="text-right">Parcela</TableHead><TableHead className="text-right">Custo</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {data.byResult.map((row) => (
                      <TableRow key={row.code ?? 'none'}>
                        <TableCell>{RESULT_LABELS[row.code] ?? row.code ?? 'Sem resultado'}</TableCell>
                        <TableCell className="text-right tabular-nums">{number.format(row.calls)}</TableCell>
                        <TableCell className="text-right tabular-nums">{percent.format(row.calls / totals.calls)}</TableCell>
                        <TableCell className="text-right tabular-nums">{cost(row.costMicros)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </section>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

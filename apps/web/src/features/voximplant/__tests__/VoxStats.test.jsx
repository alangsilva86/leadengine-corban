/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({
  readAccount: vi.fn(),
  readStats: vi.fn(),
  readConnection: vi.fn(),
  startSync: vi.fn(),
}));
vi.mock('../vox-api', () => api);

import { VoxStats } from '../VoxStats.jsx';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const connection = {
  accountName: 'conta-teste', currency: 'USD', revision: 'rev-1',
  callsSyncedAt: '2026-12-11T18:50:23.000Z', callsSyncedThrough: '2026-12-11T18:50:23.000Z',
  callsSyncError: null, callsSyncLeaseUntil: null,
};
// Números de uma sincronização real (24 h), com uma campanha apagada e ligações fora de campanha.
const stats = {
  totals: {
    calls: 187, answered: 128, voicemail: 55, scenarioSuccess: 70, uniquePhones: 154, pendingCost: 0,
    costMicros: 4_265_100, durationSeconds: 1846, answerRate: 128 / 187, avgAnsweredSeconds: 13.8, costPerAnsweredMicros: 33_321,
  },
  byDay: [
    { day: '2026-12-10', calls: 40, answered: 20, costMicros: 900_000 },
    { day: '2026-12-11', calls: 147, answered: 108, costMicros: 3_365_100 },
  ],
  byResult: [
    { code: 'Call_Answered', calls: 128, answered: 128, costMicros: 3_316_300 },
    { code: 'AMD', calls: 55, answered: 0, costMicros: 946_800 },
    { code: 'Novo_Codigo', calls: 4, answered: 0, costMicros: 2_000 },
  ],
  byCampaign: [
    { family: 'automated', id: 3902, title: 'Paraipaba 11-12', status: 'started', calls: 157, answered: 111, costMicros: 3_466_400 },
    { family: 'automated', id: 3901, title: null, status: null, calls: 15, answered: 3, costMicros: 191_700 },
    { family: null, id: null, title: null, status: null, calls: 15, answered: 14, costMicros: 607_000 },
  ],
};

const renderStats = (props = {}) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSelectCampaign = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <VoxStats connection={connection} tenantKey="tenant-1" campaign={null} onSelectCampaign={onSelectCampaign} {...props} />
    </QueryClientProvider>,
  );
  return { onSelectCampaign };
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('VoxStats', () => {
  it('mostra saldo, indicadores do período e quebras por campanha e resultado', async () => {
    api.readAccount.mockResolvedValue({ currency: 'USD', balance: 9.74 });
    api.readStats.mockResolvedValue(stats);
    const { onSelectCampaign } = renderStats();

    expect(await screen.findByText('187')).toBeInTheDocument();
    expect(screen.getAllByText('68,4%')).not.toHaveLength(0);
    expect(await screen.findByText(/US\$\s?9,74/)).toBeInTheDocument();
    expect(screen.getByText(/US\$\s?4,2651/)).toBeInTheDocument();

    const campaigns = screen.getByRole('region', { name: 'Por campanha' });
    expect(within(campaigns).getByText('Campanha #3901 (não encontrada na Vox)')).toBeInTheDocument();
    expect(within(campaigns).getByText('Fora de campanha')).toBeInTheDocument();
    await userEvent.click(within(campaigns).getByRole('button', { name: 'Paraipaba 11-12' }));
    expect(onSelectCampaign).toHaveBeenCalledWith({ family: 'automated', id: 3902, name: 'Paraipaba 11-12', status: 'started' });

    const results = screen.getByRole('region', { name: 'Por resultado' });
    expect(within(results).getByText('Caixa postal')).toBeInTheDocument();
    expect(within(results).getByText('Novo_Codigo')).toBeInTheDocument();

    const [query] = api.readStats.mock.calls[0];
    expect(query).toMatchObject({ revision: 'rev-1', family: undefined, campaignId: undefined });
    expect(Date.parse(query.to) - Date.parse(query.from)).toBeGreaterThan(6 * 86_400_000);
  });

  it('mostra em que etapa as ligações param, o custo por aceite e as quebras por horário e tentativa', async () => {
    api.readAccount.mockResolvedValue({ currency: 'USD', balance: 9.74 });
    api.readStats.mockResolvedValue({
      ...stats,
      byStage: [
        { stage: 'not_answered', calls: 4, costMicros: 2_000, medianSeconds: 0 },
        { stage: 'voicemail', calls: 55, costMicros: 946_800, medianSeconds: 11 },
        { stage: 'hung_up', calls: 96, costMicros: 2_000_000, medianSeconds: 9 },
        { stage: 'no_response', calls: 12, costMicros: 500_000, medianSeconds: 41 },
        { stage: 'refused', calls: 4, costMicros: 216_300, medianSeconds: 35 },
        { stage: 'accepted', calls: 16, costMicros: 600_000, medianSeconds: 72 },
        { stage: 'answered', calls: 0, costMicros: 0, medianSeconds: null },
      ],
      byHour: [{ hour: 9, calls: 100, answered: 80, accepted: 12 }, { hour: 15, calls: 87, answered: 48, accepted: 4 }],
      byAttempt: [{ attempt: 1, calls: 150, answered: 110, accepted: 14 }, { attempt: 2, calls: 37, answered: 18, accepted: 2 }],
    });
    renderStats();

    const funnel = await screen.findByRole('region', { name: 'Onde as ligações param' });
    expect(funnel).toHaveTextContent('De 128 atendidas, 16 aceitaram (12,5%)');
    expect(funnel).toHaveTextContent(/Custo por aceite: US\$\s?0,2666/);
    expect(within(funnel).getByText('Desligou antes de responder')).toBeInTheDocument();
    expect(within(funnel).getByText('1 min 12 s')).toBeInTheDocument();
    // Etapa sem ligações que só existe para roteiros com anotação desconhecida não aparece.
    expect(within(funnel).queryByText('Atendida, sem anotação conhecida')).not.toBeInTheDocument();

    expect(within(screen.getByRole('region', { name: 'Por horário' })).getByText('09h')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Por tentativa' })).getByText('2ª')).toBeInTheDocument();
  });

  it('avisa quando o roteiro não anota a resposta, em vez de mostrar conversão zero', async () => {
    api.readAccount.mockResolvedValue({ currency: 'USD', balance: 1 });
    api.readStats.mockResolvedValue({
      ...stats,
      byStage: [
        { stage: 'not_answered', calls: 4, costMicros: 0, medianSeconds: 0 },
        { stage: 'voicemail', calls: 55, costMicros: 0, medianSeconds: 11 },
        { stage: 'hung_up', calls: 128, costMicros: 0, medianSeconds: 12 },
        { stage: 'no_response', calls: 0, costMicros: 0, medianSeconds: null },
        { stage: 'refused', calls: 0, costMicros: 0, medianSeconds: null },
        { stage: 'accepted', calls: 0, costMicros: 0, medianSeconds: null },
        { stage: 'answered', calls: 0, costMicros: 0, medianSeconds: null },
      ],
      byHour: [], byAttempt: [],
    });
    renderStats();
    const funnel = await screen.findByRole('region', { name: 'Onde as ligações param' });
    expect(funnel).toHaveTextContent(/Nenhuma ligação do período trouxe a resposta anotada pelo roteiro/);
    expect(funnel).not.toHaveTextContent('aceitaram');
  });

  it('pede a sincronização e explica quando ainda não há dados', async () => {
    api.readAccount.mockResolvedValue({ currency: 'USD', balance: null });
    api.readStats.mockResolvedValue({ ...stats, totals: { ...stats.totals, calls: 0 }, byDay: [], byResult: [], byCampaign: [] });
    api.startSync.mockResolvedValue({ running: true });
    api.readConnection.mockResolvedValue({ connection });
    renderStats({ connection: { ...connection, callsSyncedAt: null, callsSyncedThrough: null } });

    expect(await screen.findByText('As ligações aparecem aqui depois da primeira sincronização.')).toBeInTheDocument();
    expect(screen.getByText(/primeira cópia traz os últimos 30 dias/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Sincronizar agora/ }));
    expect(api.startSync).toHaveBeenCalledTimes(1);
  });

  it('mostra o motivo quando a última sincronização falhou', async () => {
    api.readAccount.mockResolvedValue({ currency: 'USD', balance: 1 });
    api.readStats.mockResolvedValue(stats);
    renderStats({ connection: { ...connection, callsSyncError: 'VOX_ACCESS_DENIED' } });
    expect(await screen.findByText('A última sincronização falhou: a Vox recusou o token.')).toBeInTheDocument();
  });
});

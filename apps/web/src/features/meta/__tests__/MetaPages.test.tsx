/** @vitest-environment jsdom */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { Route, Routes } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildAsset, buildStatus } from './fixtures';
import { renderWithProviders } from './test-utils';

const metaApiMock = vi.hoisted(() => ({
  getStatus: vi.fn(),
  listForms: vi.fn(),
  deleteAsset: vi.fn(),
  checkAsset: vi.fn(),
  updateAsset: vi.fn(),
}));
const authMock = vi.hoisted(() => ({ role: 'ADMIN' }));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, metaApi: metaApiMock };
});
vi.mock('@/lib/realtime/useRealtime.js', () => ({ useRealtimeEvent: () => {} }));
vi.mock('@/lib/api.js', () => ({
  API_BASE_URL: '',
  apiGet: vi.fn(() => Promise.resolve({ success: true, data: { items: [{ id: 'q1', name: 'Comercial' }] } })),
}));
vi.mock('@/features/auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { id: 'u1', role: authMock.role } }),
}));
vi.mock('@/features/users/hooks/useUsersApi', () => ({ useUsersQuery: () => ({ data: [] }) }));

import ChannelsHub from '../hub/ChannelsHub';
import LeadAdsPage from '../pages/LeadAdsPage';
import MetaChannelsPage from '../pages/MetaChannelsPage';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const page = buildAsset({ lastEventAt: new Date(Date.now() - 5 * 60 * 1000).toISOString() });
const instagram = buildAsset({
  id: 'asset-ig-1',
  kind: 'INSTAGRAM_ACCOUNT',
  externalId: 'ig1',
  username: 'corban',
  status: 'NEEDS_ATTENTION',
  issue: {
    code: 'IG_MESSAGES_ACCESS_OFF',
    title: 'Instagram sem acesso às mensagens',
    action: 'No app do Instagram, ative Permitir acesso às mensagens.',
  },
});

beforeEach(() => {
  Object.values(metaApiMock).forEach((fn) => fn.mockReset());
  authMock.role = 'ADMIN';
});

describe('Facebook e Instagram', () => {
  it('agrupa por Página, mostra o problema com a ação e permite agir (admin)', async () => {
    metaApiMock.getStatus.mockResolvedValue(buildStatus({ assets: [page, instagram], attention: 1 }));
    renderWithProviders(<MetaChannelsPage />);

    const card = await screen.findByRole('listitem', { name: 'Corban Consignado' });
    expect(within(card).getAllByText('@corban').length).toBeGreaterThan(0);
    expect(within(card).getAllByText('Atenção necessária').length).toBeGreaterThan(0);
    expect(within(card).getByText('Instagram sem acesso às mensagens')).toBeInTheDocument();
    expect(within(card).getByText(/Última mensagem há 5 minutos/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Já ajustei, verificar agora' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Conectar Página' })).toBeInTheDocument();
    expect(await within(card).findByRole('combobox', { name: 'Fila do Messenger de Corban Consignado' })).toBeEnabled();

    // Desconectar explica que as conversas ficam.
    const user = userEvent.setup();
    await user.click(within(card).getByRole('button', { name: 'Mais ações para Corban Consignado' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Desconectar' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('As conversas, os contatos e os leads que já estão no LeadEngine continuam aqui.')).toBeInTheDocument();
    metaApiMock.deleteAsset.mockResolvedValue(null);
    await user.click(within(dialog).getByRole('button', { name: 'Desconectar' }));
    await waitFor(() => expect(metaApiMock.deleteAsset).toHaveBeenCalledTimes(2));
    expect(metaApiMock.deleteAsset.mock.calls[0]?.[0]).toBe('asset-ig-1');
  });

  it('supervisor vê em modo leitura: sem conectar, sem menu, fila desabilitada', async () => {
    authMock.role = 'SUPERVISOR';
    metaApiMock.getStatus.mockResolvedValue(buildStatus({ assets: [page, instagram], attention: 1 }));
    renderWithProviders(<MetaChannelsPage />);

    const card = await screen.findByRole('listitem', { name: 'Corban Consignado' });
    expect(screen.getByText('Você está vendo em modo leitura. Só administradores conectam e alteram contas.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Conectar Página' })).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Mais ações/ })).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /verificar agora/ })).not.toBeInTheDocument();
    expect(await within(card).findByRole('combobox', { name: 'Fila do Messenger de Corban Consignado' })).toBeDisabled();
  });

  it('sem app da Meta configurado: explica quem resolve, sem botões mortos', async () => {
    metaApiMock.getStatus.mockResolvedValue(buildStatus({ configured: false }));
    renderWithProviders(<MetaChannelsPage />);
    expect(await screen.findByText('A integração com a Meta ainda não foi ativada')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Conectar/ })).not.toBeInTheDocument();
  });

  it('primeira vez: proposta de valor e uma ação', async () => {
    metaApiMock.getStatus.mockResolvedValue(buildStatus());
    renderWithProviders(<MetaChannelsPage />);
    expect(await screen.findByText('Atenda o Facebook e o Instagram junto com o WhatsApp')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Conectar Facebook e Instagram' })).toBeInTheDocument();
  });
});

describe('hub de Canais', () => {
  it('mostra as abas e a faixa de atenção com o atalho para resolver', async () => {
    metaApiMock.getStatus.mockResolvedValue(buildStatus({ assets: [page, instagram], attention: 1 }));
    renderWithProviders(
      <Routes>
        <Route path="/channels" element={<ChannelsHub />}>
          <Route index element={<p>Conteúdo do WhatsApp</p>} />
        </Route>
      </Routes>,
      { route: '/channels' },
    );
    const nav = screen.getByRole('navigation', { name: 'Canais' });
    expect(within(nav).getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: /Facebook e Instagram/ })).toHaveAttribute('href', '/channels/meta');
    expect(within(nav).getByRole('link', { name: /Formulários de anúncio/ })).toHaveAttribute('href', '/channels/lead-ads');
    expect(screen.getByText('Conteúdo do WhatsApp')).toBeInTheDocument();

    expect(await screen.findByText('1 integração precisa de atenção')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Resolver/ })).toHaveAttribute('href', '/channels/meta?focus=asset-ig-1');
  });
});

describe('Formulários de anúncio', () => {
  it('sem Página conectada: pede para conectar primeiro', async () => {
    metaApiMock.getStatus.mockResolvedValue(buildStatus());
    renderWithProviders(<LeadAdsPage />);
    expect(await screen.findByText('Conecte uma Página primeiro')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Conectar Página' })).toHaveAttribute('href', '/channels/meta?connect=1');
  });

  it('Página sem leads liberados: oferece "Liberar leads"', async () => {
    metaApiMock.getStatus.mockResolvedValue(buildStatus({ assets: [page] }));
    renderWithProviders(<LeadAdsPage />);
    expect(await screen.findByText('Libere os leads desta Página')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Liberar leads' })).toBeInTheDocument();
    expect(metaApiMock.listForms).not.toHaveBeenCalled();
  });

  it('lista os formulários e, ao ligar um sem Nome/Telefone, abre a configuração mostrando o que falta', async () => {
    const leadsPage = buildAsset({ leadsEnabled: true, grantedScopes: ['leads_retrieval'] });
    metaApiMock.getStatus.mockResolvedValue(buildStatus({ assets: [leadsPage] }));
    const { buildForm } = await import('./fixtures');
    metaApiMock.listForms.mockResolvedValue([buildForm({ stats: { received: 12, lastLeadAt: null, failed: 0 } })]);
    renderWithProviders(<LeadAdsPage />);

    const table = await screen.findByRole('table');
    expect(within(table).getByText('Consignado INSS — novembro')).toBeInTheDocument();
    expect(within(table).getByText('37')).toBeInTheDocument();
    expect(within(table).getByText('12')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(table).getByRole('switch', { name: 'Ligar Consignado INSS — novembro' }));
    expect(await screen.findByText('Escolha qual pergunta é o Nome e qual é o Telefone.')).toBeInTheDocument();
  });
});

/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildAsset, buildAuthorization } from './fixtures';
import { renderWithProviders } from './test-utils';

const metaApiMock = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, metaApi: { ...actual.metaApi, ...metaApiMock } };
});
vi.mock('@/lib/api.js', () => ({ API_BASE_URL: '' }));

import ConnectMetaSheet from '../components/connect/ConnectMetaSheet';
import { useMetaConnectFlow, type UseMetaConnectFlowOptions } from '../hooks/useMetaConnectFlow';

const LOGIN_URL = 'https://www.facebook.com/dialog/oauth?redirect_uri=https%3A%2F%2Fapi.test%2Fcb';

const Harness = ({ options, resume }: { options: UseMetaConnectFlowOptions; resume?: string }) => {
  const flow = useMetaConnectFlow(options);
  useEffect(() => {
    if (resume) flow.resumeAuthorization(resume);
    else flow.begin('messaging');
  }, []);
  return (
    <ConnectMetaSheet
      open
      onOpenChange={vi.fn()}
      flow={flow}
      assets={[]}
      queues={[]}
      queuesLoading={false}
      onRecheck={vi.fn()}
      onDone={vi.fn()}
    />
  );
};

const api = () => ({
  startOAuth: vi.fn().mockResolvedValue({ url: LOGIN_URL, state: 's' }),
  getAuthorizationAssets: vi.fn().mockResolvedValue(buildAuthorization()),
  connectAssets: vi.fn().mockResolvedValue({ assets: [buildAsset()], results: [{ pageId: '1001', ok: true }] }),
});

describe('ConnectMetaSheet', () => {
  beforeEach(() => metaApiMock.listen.mockReset());

  it('passo 1 explica pré-requisitos (com o caminho exato no Instagram) e o que vamos pedir', () => {
    renderWithProviders(<Harness options={{ api: api(), openPopup: () => null }} />);
    expect(screen.getByRole('heading', { name: 'Conectar Facebook e Instagram' })).toBeInTheDocument();
    expect(screen.getByText(/Configurações e atividade › Mensagens e respostas ao story › Controles de mensagens › Ferramentas conectadas › Permitir acesso às mensagens/)).toBeInTheDocument();
    expect(screen.getByText('Ver suas Páginas e ler e responder mensagens do Messenger e do Instagram. Não publicamos nada.')).toBeInTheDocument();
    expect(screen.getByText('marque todas as Páginas')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continuar com o Facebook' })).toBeInTheDocument();
  });

  it('pop-up bloqueado: oferece abrir de novo ou continuar nesta aba', async () => {
    const redirect = vi.fn();
    renderWithProviders(<Harness options={{ api: api(), openPopup: () => null, redirect }} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Continuar com o Facebook' }));
    expect(await screen.findByText('O navegador bloqueou a janela da Meta')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continuar nesta aba' }));
    expect(redirect).toHaveBeenCalledWith(LOGIN_URL);
  });

  it('depois de conectar, escuta a Página e confirma "Recebemos!"', async () => {
    metaApiMock.listen.mockResolvedValueOnce({ received: false, lastEventAt: null }).mockResolvedValue({ received: true, lastEventAt: new Date().toISOString() });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const flowApi = api();
    renderWithProviders(<Harness options={{ api: flowApi, openPopup: () => null }} resume="auth-1" />);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(await screen.findByRole('button', { name: /Conectar 1 Página/ }));

    expect(await screen.findByRole('heading', { name: 'Página conectada' })).toBeInTheDocument();
    expect(screen.getByText(/Mande uma mensagem para a Página agora/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Abrir no Messenger/ })).toHaveAttribute('href', 'https://m.me/1001');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    await waitFor(() => expect(screen.getByText('Recebemos! ✓')).toBeInTheDocument());
    const status = screen.getByText('Recebemos! ✓').closest('[role="status"]') as HTMLElement;
    expect(within(status).getByRole('link', { name: 'Abrir Inbox' })).toHaveAttribute('href', '/inbox');
    vi.useRealTimers();
  });
});

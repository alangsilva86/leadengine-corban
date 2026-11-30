/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiMock } = vi.hoisted(() => ({ apiMock: { apiGet: vi.fn(), apiPost: vi.fn() } }));

vi.mock('@/lib/api.js', () => ({ apiGet: apiMock.apiGet, apiPost: apiMock.apiPost }));

import ContactMargins from '../components/ContactMargins.jsx';
import { buildVinculo, buildVinculos, singleVinculo } from '../stories/fixtures.js';

const apiError = (status, error = {}) => Object.assign(new Error(error.message ?? 'erro'), { status, payload: { success: false, error } });

/** Vínculo com leitura de agora há pouco, para o pedido não depender da data fixa dos fixtures. */
const freshVinculos = (overrides = {}) =>
  buildVinculos([buildVinculo({ observedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), ...overrides })]);

const renderWithClient = (ui) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

describe('ContactMargins', () => {
  beforeEach(() => {
    apiMock.apiGet.mockResolvedValue({ success: true, data: freshVinculos() });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('busca os vínculos do contato e mostra o cartão', async () => {
    renderWithClient(<ContactMargins contactId="contact 1" />);

    expect(await screen.findByRole('region', { name: 'Margem consignável' })).toBeInTheDocument();
    expect(apiMock.apiGet).toHaveBeenCalledWith('/api/contacts/contact%201/vinculos');
  });

  it('contato sem vínculo: nada aparece, nem a moldura', async () => {
    apiMock.apiGet.mockResolvedValue({ success: true, data: buildVinculos([]) });
    const wrap = vi.fn((card) => <div data-testid="frame">{card}</div>);
    const { container } = renderWithClient(<ContactMargins contactId="contact-1" wrap={wrap} />);

    await waitFor(() => expect(apiMock.apiGet).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(wrap).not.toHaveBeenCalled();
  });

  it('pedido de nova leitura com sucesso: chama a rota e passa a mostrar quando foi pedido', async () => {
    const requestedAt = new Date().toISOString();
    apiMock.apiPost.mockResolvedValue({ success: true, data: { requestedAt } });
    const user = userEvent.setup({ delay: null });
    renderWithClient(<ContactMargins contactId="contact-1" />);

    await user.click(await screen.findByRole('button', { name: 'Pedir nova leitura' }));

    expect(apiMock.apiPost).toHaveBeenCalledWith('/api/contacts/contact-1/vinculos/vinc-1/refresh-request', {});
    expect(await screen.findByRole('status')).toHaveTextContent(/Nova leitura pedida em \d{2}\/\d{2} às \d{2}:\d{2}/);
    expect(screen.queryByRole('button', { name: /nova leitura/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('mantém o estado depois de recarregar: vem de refreshRequestedAt', async () => {
    apiMock.apiGet.mockResolvedValue({
      success: true,
      data: freshVinculos({ refreshRequestedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
    });
    renderWithClient(<ContactMargins contactId="contact-1" />);

    expect(await screen.findByRole('status')).toHaveTextContent('Nova leitura pedida em');
    expect(screen.queryByRole('button', { name: /nova leitura/i })).not.toBeInTheDocument();
    expect(apiMock.apiPost).not.toHaveBeenCalled();
  });

  it('409: avisa que já existe um pedido e recarrega os vínculos', async () => {
    apiMock.apiPost.mockRejectedValue(apiError(409, { code: 'REFRESH_ALREADY_REQUESTED', message: 'Conflict' }));
    const user = userEvent.setup({ delay: null });
    renderWithClient(<ContactMargins contactId="contact-1" />);

    await user.click(await screen.findByRole('button', { name: 'Pedir nova leitura' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Já existe um pedido de nova leitura para este vínculo nas últimas 24 h. Aguarde a operação do Margens concluir a consulta.',
    );
    expect(screen.queryByRole('button', { name: /nova leitura/i })).not.toBeInTheDocument();
    // Sem a data no erro, a tela busca de novo para trazer o refreshRequestedAt do servidor.
    await waitFor(() => expect(apiMock.apiGet).toHaveBeenCalledTimes(2));
  });

  it('409 com a data do pedido existente: usa a data informada', async () => {
    const existing = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    apiMock.apiPost.mockRejectedValue(apiError(409, { code: 'REFRESH_ALREADY_REQUESTED', details: { requestedAt: existing } }));
    const user = userEvent.setup({ delay: null });
    renderWithClient(<ContactMargins contactId="contact-1" />);

    await user.click(await screen.findByRole('button', { name: 'Pedir nova leitura' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Nova leitura pedida em');
    expect(screen.getByRole('alert')).toHaveTextContent('Já existe um pedido de nova leitura');
  });

  it('outra falha no pedido: mostra o erro e deixa tentar de novo', async () => {
    apiMock.apiPost.mockRejectedValue(apiError(500, { message: 'Internal Server Error' }));
    const user = userEvent.setup({ delay: null });
    renderWithClient(<ContactMargins contactId="contact-1" />);

    await user.click(await screen.findByRole('button', { name: 'Pedir nova leitura' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Não foi possível pedir a nova leitura.');
    expect(screen.getByRole('button', { name: 'Pedir nova leitura' })).toBeEnabled();
  });

  it('falha ao carregar: estado de erro com nova tentativa; 404 não mostra nada', async () => {
    apiMock.apiGet.mockRejectedValueOnce(apiError(500, { message: 'Internal Server Error' }));
    const user = userEvent.setup({ delay: null });
    renderWithClient(<ContactMargins contactId="contact-1" />);

    // O hook tenta mais uma vez antes de desistir (falhas passageiras).
    apiMock.apiGet.mockRejectedValueOnce(apiError(500, { message: 'Internal Server Error' }));
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent(
      'Não foi possível carregar os vínculos e as margens.',
    );
    apiMock.apiGet.mockResolvedValue({ success: true, data: singleVinculo });
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(await screen.findByRole('article', { name: 'Governo do Estado de Goiás' })).toBeInTheDocument();

    cleanup();
    apiMock.apiGet.mockRejectedValue(apiError(404, { message: 'Not Found' }));
    const { container } = renderWithClient(<ContactMargins contactId="outro" />);
    await waitFor(() => expect(apiMock.apiGet).toHaveBeenCalledWith('/api/contacts/outro/vinculos'));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

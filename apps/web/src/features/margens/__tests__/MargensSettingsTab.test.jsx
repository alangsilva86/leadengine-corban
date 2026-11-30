/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, toastMock, clipboardMock } = vi.hoisted(() => ({
  api: { listMargensCredentials: vi.fn(), createMargensCredential: vi.fn(), revokeMargensCredential: vi.fn() },
  toastMock: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  clipboardMock: { copy: vi.fn(async () => true) },
}));

vi.mock('../credentialsApi.js', () => api);
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('@/hooks/use-clipboard.js', () => ({ useClipboard: () => clipboardMock }));

import MargensSettingsTab from '../settings/MargensSettingsTab.jsx';
import { credentials } from '../stories/fixtures.js';

// Formulário + diálogo de confirmação: folga para máquinas ocupadas.
vi.setConfig({ testTimeout: 20_000 });

const SECRET = 'mgs_segredo-sintetico-de-teste';

const apiError = (status, error = {}) => Object.assign(new Error(error.message ?? 'erro'), { status, payload: { success: false, error } });

describe('MargensSettingsTab', () => {
  beforeEach(() => {
    api.listMargensCredentials.mockResolvedValue(credentials);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lista rótulo, identificador, criação, último uso e situação', async () => {
    render(<MargensSettingsTab />);

    const active = (await screen.findByText('Margens produção')).closest('tr');
    expect(within(active).getByText('mgk_0f1e2d3c4b5a69788796a5b4')).toBeInTheDocument();
    expect(within(active).getByText('Ativa')).toBeInTheDocument();
    expect(within(active).getByText(/^\d{2}\/\d{2}\/2027$/)).toBeInTheDocument();
    expect(within(active).getByText(/^\d{2}\/\d{2} às \d{2}:\d{2}$/)).toBeInTheDocument();
    expect(within(active).getByRole('button', { name: 'Revogar a credencial Margens produção' })).toBeInTheDocument();

    const revoked = screen.getByText('Margens homologação').closest('tr');
    expect(within(revoked).getByText(/^Revogada em \d{2}\/\d{2}\/2027$/)).toBeInTheDocument();
    expect(within(revoked).getByText('Nunca usada')).toBeInTheDocument();
    expect(within(revoked).queryByRole('button')).not.toBeInTheDocument();
  });

  it('sem credenciais: estado vazio', async () => {
    api.listMargensCredentials.mockResolvedValue([]);
    render(<MargensSettingsTab />);
    expect(await screen.findByText('Nenhuma credencial criada')).toBeInTheDocument();
  });

  it('falha ao listar: erro com nova tentativa', async () => {
    api.listMargensCredentials.mockRejectedValueOnce(apiError(500, { message: 'Internal Server Error' }));
    const user = userEvent.setup({ delay: null });
    render(<MargensSettingsTab />);

    expect(await screen.findByText('Não foi possível carregar as credenciais')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(await screen.findByText('Margens produção')).toBeInTheDocument();
  });

  it('exige rótulo antes de criar', async () => {
    const user = userEvent.setup({ delay: null });
    render(<MargensSettingsTab />);
    await screen.findByText('Margens produção');

    await user.click(screen.getByRole('button', { name: 'Criar credencial' }));
    expect(screen.getByText('Informe um rótulo para identificar a credencial.')).toBeInTheDocument();
    expect(api.createMargensCredential).not.toHaveBeenCalled();
  });

  it('cria a credencial e mostra o segredo uma única vez, com aviso e botão de copiar', async () => {
    api.listMargensCredentials.mockResolvedValue([]);
    api.createMargensCredential.mockResolvedValue({
      id: 'cred-9',
      provider: 'margens',
      keyId: 'mgk_novo0000000000000000000',
      label: 'Margens produção',
      createdAt: new Date().toISOString(),
      revokedAt: null,
      lastUsedAt: null,
      active: true,
      secret: SECRET,
    });
    const user = userEvent.setup({ delay: null });
    render(<MargensSettingsTab />);
    await screen.findByText('Nenhuma credencial criada');

    await user.type(screen.getByLabelText('Rótulo da nova credencial'), '  Margens produção ');
    await user.click(screen.getByRole('button', { name: 'Criar credencial' }));

    await waitFor(() => expect(api.createMargensCredential).toHaveBeenCalledWith({ label: 'Margens produção' }));
    const panel = await screen.findByRole('alert');
    expect(panel).toHaveTextContent('Copie o segredo agora: ele não será mostrado de novo');
    expect(within(panel).getByTestId('margens-secret')).toHaveTextContent(SECRET);
    expect(within(panel).getByText('mgk_novo0000000000000000000')).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: 'Copiar segredo' }));
    expect(clipboardMock.copy).toHaveBeenCalledWith(SECRET, expect.objectContaining({ successMessage: 'Segredo copiado.' }));

    // A credencial entra na lista sem o segredo.
    const row = screen.getByRole('row', { name: /Margens produção/ });
    expect(within(row).getByText('Ativa')).toBeInTheDocument();
    expect(within(row).queryByText(SECRET)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Rótulo da nova credencial')).toHaveValue('');

    await user.click(within(panel).getByRole('button', { name: 'Já copiei, ocultar o segredo' }));
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
    expect(screen.queryByText(/Copie o segredo agora/)).not.toBeInTheDocument();
  });

  it('mostra a mensagem da API quando a criação falha (ex.: cofre não configurado)', async () => {
    api.createMargensCredential.mockRejectedValue(
      apiError(503, { code: 'INTEGRATION_SECRETS_NOT_CONFIGURED', message: 'Defina INTEGRATION_CREDENTIALS_ENCRYPTION_KEY no servidor para usar a integração com o Margens.' }),
    );
    const user = userEvent.setup({ delay: null });
    render(<MargensSettingsTab />);
    await screen.findByText('Margens produção');

    await user.type(screen.getByLabelText('Rótulo da nova credencial'), 'Nova');
    await user.click(screen.getByRole('button', { name: 'Criar credencial' }));

    expect(await screen.findByText(/Defina INTEGRATION_CREDENTIALS_ENCRYPTION_KEY no servidor/)).toBeInTheDocument();
    expect(screen.queryByTestId('margens-secret')).not.toBeInTheDocument();
  });

  it('revoga só depois da confirmação', async () => {
    api.revokeMargensCredential.mockResolvedValue({ ...credentials[0], revokedAt: new Date().toISOString(), active: false });
    const user = userEvent.setup({ delay: null });
    render(<MargensSettingsTab />);

    await user.click(await screen.findByRole('button', { name: 'Revogar a credencial Margens produção' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Revogar a credencial Margens produção?');
    expect(dialog).toHaveTextContent('Não dá para desfazer');
    expect(api.revokeMargensCredential).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.revokeMargensCredential).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Revogar a credencial Margens produção' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revogar credencial' }));

    await waitFor(() => expect(api.revokeMargensCredential).toHaveBeenCalledWith('cred-1'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    const row = screen.getByText('Margens produção').closest('tr');
    expect(within(row).getByText(/^Revogada em/)).toBeInTheDocument();
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    expect(toastMock.success).toHaveBeenCalledWith('Credencial revogada.');
  });

  it('falha ao revogar: mantém a credencial ativa e avisa', async () => {
    api.revokeMargensCredential.mockRejectedValue(apiError(500, { message: 'Internal Server Error' }));
    const user = userEvent.setup({ delay: null });
    render(<MargensSettingsTab />);

    await user.click(await screen.findByRole('button', { name: 'Revogar a credencial Margens produção' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revogar credencial' }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Não foi possível revogar a credencial', expect.any(Object)));
    expect(within(screen.getByText('Margens produção').closest('tr')).getByText('Ativa')).toBeInTheDocument();
  });
});

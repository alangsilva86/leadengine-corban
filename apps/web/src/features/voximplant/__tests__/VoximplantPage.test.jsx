/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({
  readConnection: vi.fn(async () => ({ connection: null })),
  saveConnection: vi.fn(),
}));
vi.mock('../vox-api', () => api);
vi.mock('@/features/auth/AuthProvider.jsx', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' } }) }));

import VoximplantPage from '../VoximplantPage.jsx';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('conexão com a Voximplant Kit', () => {
  it('mostra o motivo embaixo de cada campo que a API recusou', async () => {
    const failure = Object.assign(new Error('Corpo da requisição inválido.'), {
      status: 400,
      payload: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Corpo da requisição inválido.', details: { errors: [
        { field: 'accountName', message: 'Use o nome da conta como aparece na Kit (por exemplo, fator), sem espaços nem acentos.' },
      ] } } },
    });
    api.saveConnection.mockRejectedValueOnce(failure);
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><VoximplantPage /></QueryClientProvider>);

    await user.type(await screen.findByLabelText('Nome da conta'), 'Fator Card');
    await user.type(screen.getByLabelText('Token de API'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Validar e salvar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Revise os campos destacados.');
    const account = screen.getByLabelText('Nome da conta');
    expect(account).toHaveAttribute('aria-invalid', 'true');
    expect(account).toHaveAccessibleDescription(/sem espaços nem acentos/);
    expect(screen.queryByText('Corpo da requisição inválido.')).not.toBeInTheDocument();
    expect(api.saveConnection).toHaveBeenCalledWith({ accountName: 'Fator Card', apiHost: 'kitapi-br.voximplant.com', token: 'abc' });
  });
});

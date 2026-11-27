/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, toastMock } = vi.hoisted(() => ({
  api: {
    fetchOutreachSettings: vi.fn(),
    saveOutreachSettings: vi.fn(),
    checkSuppression: vi.fn(),
    addSuppression: vi.fn(),
    removeSuppression: vi.fn(),
    importSuppressions: vi.fn(),
  },
  toastMock: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../api.js', () => api);
vi.mock('sonner', () => ({ toast: toastMock }));

import OutreachSettingsTab from '../OutreachSettingsTab.jsx';

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const SAVED = {
  enabled: false,
  identity: { companyName: '', cnpj: '', partnerBank: '' },
  timezone: 'America/Sao_Paulo',
  contactHours: { weekdays: ['09:00', '18:00'], saturday: ['09:00', '13:00'] },
  extraClosedDates: [],
  limits: {},
};

describe('OutreachSettingsTab', () => {
  beforeEach(() => {
    api.fetchOutreachSettings.mockResolvedValue(SAVED);
    api.saveOutreachSettings.mockImplementation(async (payload) => payload);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('mostra os riscos residuais e só libera ativar com a identificação completa', async () => {
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    expect(await screen.findByText(/Créditos consignados/)).toBeInTheDocument();
    expect(screen.getByText(/cliente não oficial/)).toBeInTheDocument();
    expect(screen.getByText(/revisão jurídica/)).toBeInTheDocument();

    const toggle = screen.getByRole('switch', { name: /permitir iniciar conversas/i });
    expect(toggle).toBeDisabled();

    await user.type(screen.getByLabelText('Nome da empresa'), 'Crédito Fácil');
    await user.type(screen.getByLabelText('CNPJ'), '11222333000181');
    expect(screen.getByLabelText('CNPJ')).toHaveValue('11.222.333/0001-81');
    await user.type(screen.getByLabelText('Banco parceiro'), 'Banco X');
    expect(toggle).toBeEnabled();

    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));
    expect(await screen.findByText('Confirme que leu os riscos antes de ativar')).toBeInTheDocument();
    expect(api.saveOutreachSettings).not.toHaveBeenCalled();

    await user.click(screen.getByRole('checkbox', { name: /li os riscos/i }));
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));

    await waitFor(() => expect(api.saveOutreachSettings).toHaveBeenCalledTimes(1));
    expect(api.saveOutreachSettings.mock.calls[0][0]).toMatchObject({
      enabled: true,
      identity: { companyName: 'Crédito Fácil', cnpj: '11.222.333/0001-81', partnerBank: 'Banco X' },
      contactHours: { weekdays: ['09:00', '18:00'], saturday: ['09:00', '13:00'] },
      firstMessageTemplate: expect.stringContaining('responda SAIR'),
      optOutConfirmation: expect.stringContaining('Você não vai mais receber'),
    });
    expect(toastMock.success).toHaveBeenCalledWith('Proteção do WhatsApp salva');
  });

  it('permite fechar os sábados e volta limites em branco ao padrão', async () => {
    api.fetchOutreachSettings.mockResolvedValue({ ...SAVED, limits: { dailyCap: 40, pacingSeconds: 90 } });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const dailyCap = await screen.findByLabelText(/primeiros contatos por número/i);
    expect(dailyCap).toHaveValue(40);
    expect(screen.getByLabelText(/intervalo mínimo/i)).toHaveValue(null);
    await user.clear(dailyCap);
    await user.click(screen.getByRole('checkbox', { name: /não iniciar conversas aos sábados/i }));
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));

    await waitFor(() => expect(api.saveOutreachSettings).toHaveBeenCalledTimes(1));
    const payload = api.saveOutreachSettings.mock.calls[0][0];
    expect(payload.contactHours.saturday).toBeNull();
    expect(payload.limits.dailyCap).toBe(80);
  });

  it('valida CNPJ e limites que tentam afrouxar o padrão', async () => {
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    await user.type(await screen.findByLabelText('CNPJ'), '11222333000182');
    await user.type(screen.getByLabelText(/primeiros contatos por número/i), '200');
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));

    expect(await screen.findByText('CNPJ inválido. Confira os números.')).toBeInTheDocument();
    expect(screen.getByText('Use um número entre 1 e 80.')).toBeInTheDocument();
    expect(api.saveOutreachSettings).not.toHaveBeenCalled();
  });

  it('confere o modelo da primeira mensagem e insere campos no cursor', async () => {
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const template = await screen.findByLabelText('Modelo da primeira mensagem');
    fireEvent.change(template, { target: { value: 'Oi! Veja https://oferta.com' } });
    const checklist = screen.getByRole('list', { name: /conferência da primeira mensagem/i });
    expect(within(checklist).getByText('Sem links').closest('li')).toHaveAttribute('data-state', 'fail');

    await user.click(screen.getByRole('button', { name: 'Restaurar padrão' }));
    expect(template.value).toContain('{{empresa}}');
    expect(within(checklist).getByText('Sem links').closest('li')).toHaveAttribute('data-state', 'ok');
  });

  it('mostra o motivo quando a API recusa ativar sem identificação', async () => {
    api.fetchOutreachSettings.mockResolvedValue({
      ...SAVED,
      identity: { companyName: 'Crédito Fácil', cnpj: '11222333000181', partnerBank: 'Banco X' },
    });
    api.saveOutreachSettings.mockRejectedValue(
      Object.assign(new Error('x'), { status: 400, payload: { success: false, error: { code: 'OUTREACH_IDENTITY_REQUIRED', message: 'x' } } }),
    );
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    await user.click(await screen.findByRole('switch', { name: /permitir iniciar conversas/i }));
    await user.click(screen.getByRole('checkbox', { name: /li os riscos/i }));
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));

    expect(await screen.findByText('Faltam os dados da empresa')).toBeInTheDocument();
  });

  it('destaca os campos que a API diz faltar (details.missing)', async () => {
    api.fetchOutreachSettings.mockResolvedValue({
      ...SAVED,
      identity: { companyName: 'Crédito Fácil', cnpj: '11222333000181', partnerBank: 'Banco X' },
    });
    api.saveOutreachSettings.mockRejectedValue(
      Object.assign(new Error('x'), {
        status: 400,
        payload: { success: false, error: { code: 'OUTREACH_IDENTITY_REQUIRED', message: 'x', details: { missing: ['partnerBank'] } } },
      }),
    );
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    await user.click(await screen.findByRole('switch', { name: /permitir iniciar conversas/i }));
    await user.click(screen.getByRole('checkbox', { name: /li os riscos/i }));
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));

    expect(await screen.findByText('Informe o banco parceiro para ativar.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Faltou: banco parceiro');
  });

  it('mantém o resultado e mostra o erro quando a remoção é recusada', async () => {
    api.checkSuppression.mockResolvedValue({
      suppressed: true,
      entries: [{ id: 's1', reason: 'MANUAL', source: 'Cadastro manual', createdAt: '2026-11-01T12:00:00Z' }],
    });
    api.removeSuppression.mockRejectedValue(
      Object.assign(new Error('Sem permissão para remover.'), {
        status: 409,
        payload: { success: false, error: { code: 'SUPPRESSION_NOT_REMOVABLE', message: 'Entradas de listas externas não podem ser removidas.' } },
      }),
    );
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const section = (await screen.findByRole('heading', { name: 'Verificar um número' })).closest('section');
    await user.type(within(section).getByLabelText('Telefone'), '(11) 98765-4321');
    await user.click(within(section).getByRole('button', { name: /verificar/i }));
    await user.click(await within(section).findByRole('button', { name: /remover/i }));

    expect(await within(section).findByRole('alert')).toHaveTextContent('Entradas de listas externas não podem ser removidas.');
    expect(within(section).getByText('Lista da empresa')).toBeInTheDocument();
  });

  it('avisa quando o número já estava na lista', async () => {
    api.addSuppression.mockResolvedValue({ id: 's1', reason: 'MANUAL', created: false });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const section = (await screen.findByRole('heading', { name: 'Adicionar um número' })).closest('section');
    await user.type(within(section).getByLabelText('Telefone'), '(11) 98765-4321');
    await user.click(within(section).getByRole('button', { name: /adicionar à lista/i }));

    expect(await within(section).findByText(/já estava na lista\.$/)).toBeInTheDocument();
  });

  it('informa quantos números já entraram quando um lote da importação falha', async () => {
    api.importSuppressions.mockImplementation(async ({ phones, onProgress }) => {
      onProgress?.(1, phones.length);
      throw Object.assign(new Error('Falha'), { status: 500, payload: { success: false, error: { message: 'Erro interno' } } });
    });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const section = (await screen.findByRole('heading', { name: 'Importar lista' })).closest('section');
    const file = new File(['(11) 98765-4321\n21 3333-4444\n'], 'nmp.csv', { type: 'text/csv' });
    await user.upload(within(section).getByLabelText('Arquivo'), file);
    await user.type(within(section).getByLabelText('Origem da lista'), 'Não Me Perturbe 25/11');
    await user.click(await within(section).findByRole('button', { name: 'Importar' }));

    expect(await within(section).findByRole('alert')).toHaveTextContent(/1 de 2 números já foram importados/);
  });

  it('verifica um número na lista de não contato', async () => {
    api.checkSuppression.mockResolvedValue({
      suppressed: true,
      entries: [{ id: 's1', reason: 'MANUAL', source: 'Cadastro manual', createdAt: '2026-11-01T12:00:00Z' }],
    });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const section = (await screen.findByRole('heading', { name: 'Verificar um número' })).closest('section');
    await user.type(within(section).getByLabelText('Telefone'), '(11) 98765-4321');
    await user.click(within(section).getByRole('button', { name: /verificar/i }));

    expect(api.checkSuppression).toHaveBeenCalledWith('+5511987654321');
    expect(await within(section).findByText('Lista da empresa')).toBeInTheDocument();
    await user.click(within(section).getByRole('button', { name: /remover/i }));
    expect(api.removeSuppression).toHaveBeenCalledWith('s1');
  });

  it('supervisor: só a lista de não contato (sem configurações nem importação)', async () => {
    api.checkSuppression.mockResolvedValue({
      suppressed: true,
      entries: [{ id: 's1', reason: 'MANUAL', source: 'Cadastro manual', createdAt: '2026-11-01T12:00:00Z' }],
    });
    const user = userEvent.setup();
    render(<OutreachSettingsTab canManage={false} />);

    const section = (await screen.findByRole('heading', { name: 'Verificar um número' })).closest('section');
    expect(screen.getByRole('heading', { name: 'Adicionar um número' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Importar lista' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /permitir iniciar conversas/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /salvar alterações/i })).not.toBeInTheDocument();
    expect(api.fetchOutreachSettings).not.toHaveBeenCalled();

    await user.type(within(section).getByLabelText('Telefone'), '(11) 98765-4321');
    await user.click(within(section).getByRole('button', { name: /verificar/i }));
    await user.click(await within(section).findByRole('button', { name: /remover/i }));
    expect(api.removeSuppression).toHaveBeenCalledWith('s1');
  });

  it('importa um CSV e mostra os totais', async () => {
    api.importSuppressions.mockResolvedValue({ imported: 2, duplicates: 1, invalid: 0 });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const section = (await screen.findByRole('heading', { name: 'Importar lista' })).closest('section');
    const file = new File(['telefone\n(11) 98765-4321\n21 3333-4444\n11987654321\nabc\n'], 'nmp.csv', { type: 'text/csv' });
    await user.upload(within(section).getByLabelText('Arquivo'), file);
    expect(await within(section).findByText(/2 números encontrados em nmp\.csv/)).toBeInTheDocument();

    const importButton = within(section).getByRole('button', { name: 'Importar' });
    expect(importButton).toBeDisabled();
    await user.type(within(section).getByLabelText('Origem da lista'), 'Não Me Perturbe 25/11');
    await user.click(importButton);

    await waitFor(() => expect(api.importSuppressions).toHaveBeenCalledTimes(1));
    expect(api.importSuppressions.mock.calls[0][0]).toMatchObject({
      phones: ['+5511987654321', '+552133334444'],
      reason: 'NAO_ME_PERTURBE',
      source: 'Não Me Perturbe 25/11',
    });
    const totals = await within(section).findByText('Importados');
    expect(totals.nextSibling).toHaveTextContent('2');
    expect(within(section).getByText('Já estavam na lista').nextSibling).toHaveTextContent('1');
  });
});

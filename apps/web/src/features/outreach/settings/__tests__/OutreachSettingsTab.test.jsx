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

  it('teto diário da empresa (todos os números): mostra o valor salvo, deixa baixar e recusa passar do padrão', async () => {
    api.fetchOutreachSettings.mockResolvedValue({ ...SAVED, limits: { tenantDailyCap: 40 } });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const tenantCap = await screen.findByLabelText('Primeiros contatos da empresa, por dia');
    expect(tenantCap).toHaveValue(40);
    expect(tenantCap).toHaveAttribute('placeholder', '80');
    expect(screen.getByText(/somando todos os números/)).toBeInTheDocument();
    // O teto por número continua sendo outro campo.
    expect(screen.getByLabelText(/primeiros contatos por número/i)).toHaveValue(null);

    await user.clear(tenantCap);
    await user.type(tenantCap, '120');
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));
    expect(await screen.findByText('Use um número entre 1 e 80.')).toBeInTheDocument();
    expect(api.saveOutreachSettings).not.toHaveBeenCalled();

    await user.clear(tenantCap);
    await user.type(tenantCap, '30');
    await user.click(screen.getByRole('button', { name: /salvar alterações/i }));
    await waitFor(() => expect(api.saveOutreachSettings).toHaveBeenCalledTimes(1));
    expect(api.saveOutreachSettings.mock.calls[0][0].limits).toMatchObject({ tenantDailyCap: 30, dailyCap: 80 });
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

  it('óbito aparece com rótulo próprio e sem opção de remover', async () => {
    api.checkSuppression.mockResolvedValue({
      suppressed: true,
      entries: [
        { id: 's9', reason: 'DECEASED', source: 'margens', createdAt: '2026-11-01T12:00:00Z' },
        { id: 's1', reason: 'MANUAL', source: 'Cadastro manual', createdAt: '2026-11-01T12:00:00Z' },
      ],
    });
    const user = userEvent.setup();
    render(<OutreachSettingsTab />);

    const section = (await screen.findByRole('heading', { name: 'Verificar um número' })).closest('section');
    await user.type(within(section).getByLabelText('Telefone'), '(11) 98765-4321');
    await user.click(within(section).getByRole('button', { name: /verificar/i }));

    const deceased = (await within(section).findByText('Óbito informado')).closest('li');
    expect(within(deceased).queryByRole('button')).not.toBeInTheDocument();
    expect(within(deceased).getByText('Bloqueio por óbito: não pode ser removido.')).toBeInTheDocument();
    // Só a entrada manual continua com "Remover".
    expect(within(section).getAllByRole('button', { name: /remover/i })).toHaveLength(1);

    // E o motivo não é oferecido para inclusão manual.
    const add = screen.getByRole('heading', { name: 'Adicionar um número' }).closest('section');
    await user.click(within(add).getByRole('combobox'));
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: 'Lista da empresa' })).toBeInTheDocument();
    expect(within(listbox).queryByRole('option', { name: 'Óbito informado' })).not.toBeInTheDocument();
  }, 15_000);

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
    expect(screen.queryByRole('switch', { name: /legítimo interesse/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Base legal da abordagem')).not.toBeInTheDocument();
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

  describe('base legal da abordagem (legítimo interesse dos leads do Margens)', () => {
    const REFERENCE = 'Parecer jurídico nº 12/2026';

    it('explica o que muda, exige a referência do parecer para ligar e envia só o que o administrador edita', async () => {
      const user = userEvent.setup();
      render(<OutreachSettingsTab />);

      expect(await screen.findByText('Base legal da abordagem')).toBeInTheDocument();
      expect(screen.getByText(/podem receber o primeiro contato sem aceite registrado/)).toBeInTheDocument();
      expect(screen.getByText(/Todas as outras regras continuam/)).toBeInTheDocument();
      expect(screen.getByText('Ainda não foi ligada nesta empresa.')).toBeInTheDocument();

      const toggle = screen.getByRole('switch', { name: /abordar leads do margens por legítimo interesse/i });
      expect(toggle).not.toBeChecked();
      await user.click(toggle);
      await user.click(screen.getByRole('button', { name: /salvar alterações/i }));
      expect(await screen.findByText('Informe a referência do parecer jurídico para ligar.')).toBeInTheDocument();
      expect(api.saveOutreachSettings).not.toHaveBeenCalled();

      await user.type(screen.getByLabelText('Referência do parecer jurídico'), `  ${REFERENCE}  `);
      await user.click(screen.getByRole('button', { name: /salvar alterações/i }));
      await waitFor(() => expect(api.saveOutreachSettings).toHaveBeenCalledTimes(1));
      expect(api.saveOutreachSettings.mock.calls[0][0].legalBasis).toEqual({
        legitimateInterest: { enabled: true, reference: REFERENCE },
      });
      // Ligar o legítimo interesse não liga o início de conversas.
      expect(api.saveOutreachSettings.mock.calls[0][0].enabled).toBe(false);
    });

    it('mostra quem ligou e quando, e destaca o campo quando a API recusa sem referência', async () => {
      api.fetchOutreachSettings.mockResolvedValue({
        ...SAVED,
        legalBasis: {
          legitimateInterest: {
            enabled: true,
            reference: REFERENCE,
            enabledAt: new Date(2026, 10, 24, 14, 5).toISOString(),
            enabledById: 'u1',
            enabledByName: 'Alan Admin',
            disabledAt: null,
            disabledById: null,
            disabledByName: null,
          },
        },
      });
      api.saveOutreachSettings.mockRejectedValue({
        payload: {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Informe a referência do parecer jurídico para ligar a abordagem por legítimo interesse.',
            details: { reason: 'LEGAL_OPINION_REFERENCE_REQUIRED' },
          },
        },
      });
      const user = userEvent.setup();
      render(<OutreachSettingsTab />);

      expect(await screen.findByText('Ligada por Alan Admin em 24/11/2026 às 14:05.')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /legítimo interesse/i })).toBeChecked();
      const reference = screen.getByLabelText('Referência do parecer jurídico');
      expect(reference).toHaveValue(REFERENCE);
      expect(reference).toHaveAttribute('maxLength', '300');

      // Outro campo alterado; a API recusa (ex.: referência apagada por outra pessoa entre a leitura e o salvar).
      await user.type(screen.getByLabelText(/primeiros contatos por número/i), '40');
      await user.click(screen.getByRole('button', { name: /salvar alterações/i }));
      expect(await screen.findByText('Informe a referência do parecer jurídico para ligar.')).toBeInTheDocument();
    });
  });
});

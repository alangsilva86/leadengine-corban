/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, toastMock } = vi.hoisted(() => ({
  api: { listRateTables: vi.fn(), createRateTable: vi.fn(), updateRateTable: vi.fn(), deleteRateTable: vi.fn() },
  toastMock: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('../api.js', () => api);
vi.mock('sonner', () => ({ toast: toastMock }));

import RateTablesCard, { validateRateTableForm } from '../settings/RateTablesCard.jsx';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// Formulário em diálogo + confirmação: folga para máquinas ocupadas.
vi.setConfig({ testTimeout: 20_000 });

const apiError = (status, error = {}) => Object.assign(new Error(error.message ?? 'erro'), { status, payload: { success: false, error } });

const TABLES = [
  { id: 'rt1', name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96, isActive: true },
  { id: 'rt2', name: 'Tabela Antiga', bank: null, monthlyRateBps: 205, minTermMonths: 6, maxTermMonths: 84, isActive: false },
];

describe('RateTablesCard', () => {
  beforeEach(() => {
    api.listRateTables.mockResolvedValue(TABLES.map((table) => ({ ...table })));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lista nome, banco, taxa, prazo e situação, por nome', async () => {
    render(<RateTablesCard />);

    const normal = (await screen.findByText('Tabela Normal')).closest('tr');
    expect(within(normal).getByText('Banco Exemplo')).toBeInTheDocument();
    expect(within(normal).getByText('1,80% a.m.')).toBeInTheDocument();
    expect(within(normal).getByText('12–96 meses')).toBeInTheDocument();
    expect(within(normal).getByText('Ativa')).toBeInTheDocument();
    expect(within(normal).getByRole('switch', { name: 'Tabela Tabela Normal ativa' })).toBeChecked();

    const old = screen.getByText('Tabela Antiga').closest('tr');
    expect(within(old).getByText('2,05% a.m.')).toBeInTheDocument();
    expect(within(old).getByText('Desativada')).toBeInTheDocument();
    const names = screen.getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0].textContent);
    expect(names).toEqual(['Tabela Antiga', 'Tabela Normal']);
  });

  it('sem tabelas: estado vazio; falha ao listar: erro com nova tentativa', async () => {
    api.listRateTables.mockResolvedValueOnce([]);
    render(<RateTablesCard />);
    expect(await screen.findByText('Nenhuma tabela de taxa')).toBeInTheDocument();

    cleanup();
    api.listRateTables.mockRejectedValueOnce(apiError(500, { message: 'Internal Server Error' }));
    const user = userEvent.setup({ delay: null });
    render(<RateTablesCard />);
    expect(await screen.findByText('Não foi possível carregar as tabelas de taxa')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Tentar/ }));
    expect(await screen.findByText('Tabela Normal')).toBeInTheDocument();
  });

  it('cria: valida os campos e envia taxa em pontos-base e prazos em meses inteiros', async () => {
    api.createRateTable.mockResolvedValue({ id: 'rt3', name: 'Portabilidade', bank: 'Banco Novo', monthlyRateBps: 166, minTermMonths: 24, maxTermMonths: 120, isActive: true });
    const user = userEvent.setup({ delay: null });
    render(<RateTablesCard />);
    await screen.findByText('Tabela Normal');

    await user.click(screen.getByRole('button', { name: 'Nova tabela' }));
    const dialog = await screen.findByRole('dialog', { name: 'Nova tabela de taxa' });
    await user.click(within(dialog).getByRole('button', { name: 'Criar tabela' }));
    expect(within(dialog).getByText('Informe o nome da tabela.')).toBeInTheDocument();
    expect(within(dialog).getByText('Informe a taxa mensal.')).toBeInTheDocument();
    expect(api.createRateTable).not.toHaveBeenCalled();

    await user.type(within(dialog).getByLabelText('Nome'), 'Portabilidade');
    await user.type(within(dialog).getByLabelText('Banco (opcional)'), 'Banco Novo');
    await user.type(within(dialog).getByLabelText('Taxa (% ao mês)'), '1,66');
    await user.clear(within(dialog).getByLabelText('Prazo mínimo (meses)'));
    await user.type(within(dialog).getByLabelText('Prazo mínimo (meses)'), '24');
    await user.clear(within(dialog).getByLabelText('Prazo máximo (meses)'));
    await user.type(within(dialog).getByLabelText('Prazo máximo (meses)'), '120');
    await user.click(within(dialog).getByRole('button', { name: 'Criar tabela' }));

    expect(api.createRateTable).toHaveBeenCalledWith({ name: 'Portabilidade', bank: 'Banco Novo', monthlyRateBps: 166, minTermMonths: 24, maxTermMonths: 120, isActive: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Portabilidade')).toBeInTheDocument();
    expect(toastMock.success).toHaveBeenCalledWith('Tabela criada.');
  });

  it('nome repetido (409): o erro aparece no campo e o diálogo continua aberto', async () => {
    api.createRateTable.mockRejectedValue(apiError(409, { code: 'RATE_TABLE_NAME_TAKEN', message: 'Já existe uma tabela de taxa com este nome.' }));
    const user = userEvent.setup({ delay: null });
    render(<RateTablesCard />);
    await screen.findByText('Tabela Normal');

    await user.click(screen.getByRole('button', { name: 'Nova tabela' }));
    const dialog = await screen.findByRole('dialog', { name: 'Nova tabela de taxa' });
    await user.type(within(dialog).getByLabelText('Nome'), 'Tabela Normal');
    await user.type(within(dialog).getByLabelText('Taxa (% ao mês)'), '1,8');
    await user.click(within(dialog).getByRole('button', { name: 'Criar tabela' }));

    expect(await within(dialog).findByText('Já existe uma tabela com este nome.')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Nome')).toHaveAttribute('aria-invalid', 'true');
  });

  it('altera: abre com os valores atuais e envia o que mudou', async () => {
    api.updateRateTable.mockResolvedValue({ ...TABLES[0], monthlyRateBps: 175 });
    const user = userEvent.setup({ delay: null });
    render(<RateTablesCard />);

    await user.click(await screen.findByRole('button', { name: 'Alterar a tabela Tabela Normal' }));
    const dialog = await screen.findByRole('dialog', { name: 'Alterar tabela de taxa' });
    expect(within(dialog).getByLabelText('Nome')).toHaveValue('Tabela Normal');
    expect(within(dialog).getByLabelText('Taxa (% ao mês)')).toHaveValue('1,80');
    expect(within(dialog).getByLabelText('Prazo máximo (meses)')).toHaveValue('96');

    await user.clear(within(dialog).getByLabelText('Taxa (% ao mês)'));
    await user.type(within(dialog).getByLabelText('Taxa (% ao mês)'), '1,75');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar alterações' }));

    expect(api.updateRateTable).toHaveBeenCalledWith('rt1', { name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 175, minTermMonths: 12, maxTermMonths: 96, isActive: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('1,75% a.m.')).toBeInTheDocument();
  });

  it('ativa/desativa pelo interruptor e apaga com confirmação', async () => {
    api.updateRateTable.mockResolvedValue({ ...TABLES[1], isActive: true });
    api.deleteRateTable.mockResolvedValue(undefined);
    const user = userEvent.setup({ delay: null });
    render(<RateTablesCard />);

    await user.click(await screen.findByRole('switch', { name: 'Tabela Tabela Antiga ativa' }));
    expect(api.updateRateTable).toHaveBeenCalledWith('rt2', { isActive: true });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Tabela Tabela Antiga ativa' })).toBeChecked());

    await user.click(screen.getByRole('button', { name: 'Apagar a tabela Tabela Normal' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Apagar a tabela Tabela Normal?' });
    expect(within(confirm).getByText(/simulações já feitas com ela continuam no histórico/)).toBeInTheDocument();
    expect(api.deleteRateTable).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Apagar tabela' }));

    expect(api.deleteRateTable).toHaveBeenCalledWith('rt1');
    await waitFor(() => expect(screen.queryByText('Tabela Normal')).not.toBeInTheDocument());
    expect(screen.getByText('Tabela Antiga')).toBeInTheDocument();
  });
});

describe('validateRateTableForm', () => {
  const form = (overrides = {}) => ({ name: 'Tabela', bank: '', rate: '1,80', minTerm: '12', maxTerm: '96', isActive: true, ...overrides });

  it('corpo em inteiros; banco vazio vira null', () => {
    expect(validateRateTableForm(form({ name: '  Tabela  ', bank: '  ' }))).toEqual({
      errors: {},
      body: { name: 'Tabela', bank: null, monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96, isActive: true },
    });
    expect(validateRateTableForm(form({ rate: '0' })).body.monthlyRateBps).toBe(0);
  });

  it('erros por campo: taxa fora do formato ou do limite, prazos fora de 1–180 e mínimo maior que o máximo', () => {
    expect(validateRateTableForm(form({ rate: '1,805' })).errors.rate).toContain('até 2 casas');
    expect(validateRateTableForm(form({ rate: '10,01' })).errors.rate).toBe('A taxa máxima é 10,00% ao mês.');
    expect(validateRateTableForm(form({ minTerm: '0' })).errors.minTerm).toBe('Use meses inteiros entre 1 e 180.');
    expect(validateRateTableForm(form({ maxTerm: '181' })).errors.maxTerm).toBe('Use meses inteiros entre 1 e 180.');
    expect(validateRateTableForm(form({ minTerm: '97' })).errors.maxTerm).toBe('O prazo máximo não pode ser menor que o mínimo.');
    expect(validateRateTableForm(form({ name: ' ' })).body).toBeNull();
  });
});

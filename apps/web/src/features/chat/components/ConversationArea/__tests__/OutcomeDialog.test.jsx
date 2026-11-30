/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import OutcomeDialog from '../OutcomeDialog.jsx';
import { LOSS_REASONS, LOSS_REASON_HELPERS, isLossReasonCode } from '../lossReasons.js';

// Diálogo + Select do Radix com digitação: folga para máquinas ocupadas (como os outros testes de diálogo do repo).
vi.setConfig({ testTimeout: 20_000 });

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const renderDialog = (props = {}) => {
  const handlers = { onConfirmLoss: vi.fn(), onConfirmSuccess: vi.fn(), onModeChange: vi.fn() };
  render(<OutcomeDialog open mode="success" lossOptions={LOSS_REASONS} {...handlers} {...props} />);
  return handlers;
};

const pickOption = async (user, trigger, optionName) => {
  await user.click(trigger);
  await user.click(await screen.findByRole('option', { name: optionName }));
};

afterEach(() => cleanup());

describe('motivos de perda', () => {
  it('traz os códigos do contrato, com número errado, sem margem e falecido', () => {
    expect(LOSS_REASONS.map((reason) => reason.value)).toEqual([
      'sem_interesse',
      'sem_margem',
      'orcamento',
      'concorrencia',
      'documentacao',
      'numero_errado',
      'falecido',
      'outro',
    ]);
    expect(LOSS_REASON_HELPERS).toMatchObject({
      numero_errado: 'Número errado',
      sem_margem: 'Sem margem disponível',
      falecido: 'Falecido',
    });
    expect(isLossReasonCode('sem_margem')).toBe(true);
    expect(isLossReasonCode('Sem margem disponível — cliente desistiu')).toBe(false);
  });

  it.each([
    ['Número errado', 'numero_errado'],
    ['Sem margem disponível', 'sem_margem'],
    ['Falecido', 'falecido'],
  ])('o atendente escolhe "%s" e o diálogo envia o código %s', async (label, code) => {
    const user = userEvent.setup({ delay: null });
    const { onConfirmLoss } = renderDialog({ mode: 'loss' });

    await pickOption(user, screen.getByRole('combobox', { name: /motivo/i }), label);
    await user.type(screen.getByLabelText('Observações (opcional)'), 'Conferido por telefone');
    await user.click(screen.getByRole('button', { name: 'Registrar perda' }));

    expect(onConfirmLoss).toHaveBeenCalledWith({ reason: code, notes: 'Conferido por telefone' });
  });

  it('não registra a perda sem motivo', async () => {
    const user = userEvent.setup({ delay: null });
    const { onConfirmLoss } = renderDialog({ mode: 'loss' });

    await user.click(screen.getByRole('button', { name: 'Registrar perda' }));
    expect(screen.getByText('Selecione um motivo para continuar.')).toBeInTheDocument();
    expect(onConfirmLoss).not.toHaveBeenCalled();
  });
});

describe('negócio fechado (Ganho)', () => {
  it('envia parcela e valor liberado em centavos inteiros, prazo em meses, produto e banco', async () => {
    const user = userEvent.setup({ delay: null });
    const { onConfirmSuccess } = renderDialog();

    await user.type(screen.getByLabelText('Parcela'), '435,10');
    await user.type(screen.getByLabelText('Valor liberado'), 'R$ 18.250,07');
    await user.type(screen.getByLabelText('Prazo (meses)'), '84');
    await pickOption(user, screen.getByRole('combobox', { name: 'Produto' }), 'Empréstimo consignado');
    await user.type(screen.getByLabelText('Banco'), ' Banco Exemplo ');
    await user.type(screen.getByLabelText('Observações'), 'Fechado por telefone');
    await user.click(screen.getByRole('button', { name: 'Registrar sucesso' }));

    expect(onConfirmSuccess).toHaveBeenCalledTimes(1);
    const payload = onConfirmSuccess.mock.calls[0][0];
    expect(payload).toEqual({
      deal: { installmentCents: 43510, releasedCents: 1825007, termMonths: 84, product: 'PAYROLL_LOAN', bank: 'Banco Exemplo' },
      notes: 'Fechado por telefone',
    });
    expect(Number.isInteger(payload.deal.installmentCents)).toBe(true);
    expect(Number.isInteger(payload.deal.releasedCents)).toBe(true);
  });

  it('só manda os campos preenchidos (todos são opcionais)', async () => {
    const user = userEvent.setup({ delay: null });
    const { onConfirmSuccess } = renderDialog();

    await user.type(screen.getByLabelText('Parcela'), '350');
    await user.click(screen.getByRole('button', { name: 'Registrar sucesso' }));

    expect(onConfirmSuccess).toHaveBeenCalledWith({ deal: { installmentCents: 35000 }, notes: undefined });
  });

  it('valor ou prazo ilegível não é enviado: o campo mostra o erro', async () => {
    const user = userEvent.setup({ delay: null });
    const { onConfirmSuccess } = renderDialog();

    await user.type(screen.getByLabelText('Parcela'), '12,345');
    await user.type(screen.getByLabelText('Prazo (meses)'), '7 anos');
    await user.click(screen.getByRole('button', { name: 'Registrar sucesso' }));

    expect(onConfirmSuccess).not.toHaveBeenCalled();
    const parcela = screen.getByLabelText('Parcela');
    expect(parcela).toHaveAttribute('aria-invalid', 'true');
    expect(parcela).toHaveAccessibleDescription('Informe o valor em reais, por exemplo 350,00.');
    expect(screen.getByText('Informe o prazo em meses, de 1 a 180.')).toBeInTheDocument();

    await user.clear(parcela);
    await user.type(parcela, '123,45');
    await user.clear(screen.getByLabelText('Prazo (meses)'));
    await user.click(screen.getByRole('button', { name: 'Registrar sucesso' }));
    expect(onConfirmSuccess).toHaveBeenCalledWith({ deal: { installmentCents: 12345 }, notes: undefined });
  });

  it('lista os produtos de margem no campo Produto', async () => {
    const user = userEvent.setup({ delay: null });
    renderDialog();

    await user.click(screen.getByRole('combobox', { name: 'Produto' }));
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: 'Cartão consignado' })).toBeInTheDocument();
    expect(within(listbox).getByRole('option', { name: 'Cartão benefício' })).toBeInTheDocument();
  });
});

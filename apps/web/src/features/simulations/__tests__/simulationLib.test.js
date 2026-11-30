import { describe, expect, it } from 'vitest';
import { installmentForReleasedAmount, simulatePayrollLoan } from '@ticketz/contracts';

import {
  buildSimulationMessage,
  describeRateTable,
  describeSimulationError,
  describeSimulationTerms,
  describeUnsupportedProduct,
  evaluateSimulationForm,
  formatCentsInput,
  formatRateBps,
  formatRateLabel,
  installmentForDesiredAmount,
  parseRateToBps,
  parseTermMonths,
} from '../lib/simulation.js';

const NBSP = String.fromCharCode(160);
const brl = (text) => text.replace('R$ ', `R$${NBSP}`);

describe('cálculo compartilhado com a API (@ticketz/contracts)', () => {
  it('dá na tela os mesmos números conferidos à mão nos testes da API', () => {
    expect(simulatePayrollLoan({ installmentCents: 10_000, termMonths: 1, monthlyRateBps: 200 }).releasedCents).toBe(9_803);
    expect(simulatePayrollLoan({ installmentCents: 12_100, termMonths: 2, monthlyRateBps: 1_000 }).releasedCents).toBe(21_000);
    expect(simulatePayrollLoan({ installmentCents: 35_000, termMonths: 84, monthlyRateBps: 180 })).toMatchObject({
      releasedCents: 1_509_952,
      totalPaidCents: 2_940_000,
      totalInterestCents: 1_430_048,
    });
    expect(simulatePayrollLoan({ installmentCents: 132_651, termMonths: 3, monthlyRateBps: 200 }).releasedCents).toBe(382_550);
    expect(installmentForReleasedAmount({ releasedCents: 1_000_000, termMonths: 84, monthlyRateBps: 180 })).toBe(23_180);
  });
});

describe('taxa e prazo digitados', () => {
  it('pontos-base ↔ texto, sem ponto flutuante', () => {
    expect(formatRateBps(180)).toBe('1,80');
    expect(formatRateBps(5)).toBe('0,05');
    expect(formatRateBps(0)).toBe('0,00');
    expect(formatRateBps(1000)).toBe('10,00');
    expect(formatRateBps(1.5)).toBeNull();
    expect(formatRateLabel(166)).toBe('1,66% a.m.');

    expect(parseRateToBps('1,8')).toBe(180);
    expect(parseRateToBps('1.80')).toBe(180);
    expect(parseRateToBps(' 2 % ')).toBe(200);
    expect(parseRateToBps('0,05')).toBe(5);
    expect(parseRateToBps('1,66')).toBe(166);
    expect(parseRateToBps('0')).toBe(0);
    expect(parseRateToBps('')).toBeNull();
    for (const invalid of ['1,805', 'abc', '1,8,0', '-1', '1e2', ',5']) {
      expect(parseRateToBps(invalid)).toBeUndefined();
    }
    // 0,29 e 0,57 são os clássicos que viram 28,999… e 56,999… em ponto flutuante.
    expect(parseRateToBps('0,29')).toBe(29);
    expect(parseRateToBps('0,57')).toBe(57);
    expect(parseRateToBps('1,15')).toBe(115);
  });

  it('prazo só em meses inteiros', () => {
    expect(parseTermMonths('84')).toBe(84);
    expect(parseTermMonths(' 12 ')).toBe(12);
    expect(parseTermMonths('')).toBeNull();
    for (const invalid of ['12,5', 'doze', '-3', '1e2']) expect(parseTermMonths(invalid)).toBeUndefined();
  });

  it('centavos → texto do campo, sem o "R$"', () => {
    expect(formatCentsInput(123_505)).toBe('1.235,05');
    expect(formatCentsInput(100)).toBe('1,00');
    expect(formatCentsInput(null)).toBe('');
  });
});

describe('evaluateSimulationForm', () => {
  const form = (overrides = {}) => ({ installmentText: '350,00', termText: '84', rateText: '1,80', rateTable: null, marginAvailableCents: 123_505, ...overrides });
  const table = { id: 'rt1', name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96, isActive: true };

  it('formulário válido: resultado ao vivo igual ao do servidor', () => {
    const evaluation = evaluateSimulationForm(form());
    expect(evaluation).toMatchObject({ errors: {}, aboveMargin: false, canSave: true, input: { installmentCents: 35_000, termMonths: 84, monthlyRateBps: 180 } });
    expect(evaluation.result).toEqual(simulatePayrollLoan({ installmentCents: 35_000, termMonths: 84, monthlyRateBps: 180 }));
  });

  it('parcela acima da margem: mostra o resultado, mas bloqueia salvar; igual à margem passa', () => {
    const above = evaluateSimulationForm(form({ installmentText: '1.235,06' }));
    expect(above).toMatchObject({ aboveMargin: true, canSave: false });
    expect(above.result).not.toBeNull();
    expect(evaluateSimulationForm(form({ installmentText: '1.235,05' }))).toMatchObject({ aboveMargin: false, canSave: true });
  });

  it('com tabela: usa a taxa dela e limita o prazo ao intervalo dela', () => {
    expect(evaluateSimulationForm(form({ rateText: '', rateTable: table })).input).toMatchObject({ monthlyRateBps: 180 });
    const outside = evaluateSimulationForm(form({ rateText: '', rateTable: table, termText: '120' }));
    expect(outside).toMatchObject({ canSave: false, result: null, errors: { term: 'A tabela Tabela Normal aceita de 12 a 96 meses.' } });
  });

  it('campos vazios ou inválidos: erro por campo e nenhum resultado', () => {
    expect(evaluateSimulationForm(form({ installmentText: '' })).errors.installment).toBe('Informe a parcela.');
    expect(evaluateSimulationForm(form({ installmentText: 'abc' })).errors.installment).toContain('em reais');
    expect(evaluateSimulationForm(form({ installmentText: '0' })).errors.installment).toContain('maior que zero');
    expect(evaluateSimulationForm(form({ installmentText: '100.000,01', marginAvailableCents: 99_999_999 })).errors.installment).toContain('máxima');
    expect(evaluateSimulationForm(form({ termText: '181' })).errors.term).toBe('O prazo vai de 1 a 180 meses.');
    expect(evaluateSimulationForm(form({ termText: '' })).errors.term).toBe('Informe o prazo em meses.');
    expect(evaluateSimulationForm(form({ rateText: '' })).errors.rate).toContain('Informe a taxa');
    expect(evaluateSimulationForm(form({ rateText: '10,01' })).errors.rate).toContain('10,00% ao mês');
    expect(evaluateSimulationForm(form({ rateText: '1,805' }))).toMatchObject({ result: null, canSave: false });
    // Taxa zero é aceita.
    expect(evaluateSimulationForm(form({ rateText: '0' })).result).toMatchObject({ releasedCents: 2_940_000, totalInterestCents: 0 });
  });

  it('valor desejado → parcela necessária, arredondada para cima', () => {
    expect(installmentForDesiredAmount({ desiredText: '10.000,00', termText: '84', rateText: '1,80' })).toBe(23_180);
    expect(installmentForDesiredAmount({ desiredText: '10.000,00', termText: '84', rateText: '', rateTable: table })).toBe(23_180);
    expect(installmentForDesiredAmount({ desiredText: '', termText: '84', rateText: '1,80' })).toBeNull();
    expect(installmentForDesiredAmount({ desiredText: '10.000,00', termText: '', rateText: '1,80' })).toBeNull();
    expect(installmentForDesiredAmount({ desiredText: '10.000,00', termText: '84', rateText: '' })).toBeNull();
    // Valor que exigiria parcela acima do limite da simulação.
    expect(installmentForDesiredAmount({ desiredText: '999.999.999,00', termText: '1', rateText: '0' })).toBeNull();
  });
});

describe('textos', () => {
  const simulation = {
    id: 's1',
    product: 'PAYROLL_LOAN',
    installmentCents: 35_000,
    termMonths: 84,
    monthlyRateBps: 180,
    releasedCents: 1_509_952,
    totalPaidCents: 2_940_000,
    totalInterestCents: 1_430_048,
    bank: 'Banco Exemplo',
  };

  it('resumo para o campo de mensagem: valores, taxa, total e o aviso de que é estimativa', () => {
    expect(buildSimulationMessage(simulation)).toBe(
      [
        'Simulação de empréstimo consignado:',
        brl('• Valor liberado estimado: R$ 15.099,52'),
        brl('• 84 parcelas de R$ 350,00'),
        '• Taxa de juros: 1,80% ao mês (Banco Exemplo)',
        brl('• Total das parcelas: R$ 29.400,00'),
        'É uma estimativa: não inclui IOF, seguro nem tarifas. O valor final é o da proposta do banco, sujeita a análise.',
      ].join('\n'),
    );
    const single = buildSimulationMessage({ ...simulation, termMonths: 1, bank: null });
    expect(single).toContain('• 1 parcela de');
    expect(single).toContain('• Taxa de juros: 1,80% ao mês\n');
    // Nada de dado interno (margem, autor, ids) no texto que vai para o cliente.
    expect(buildSimulationMessage({ ...simulation, margin: { availableCents: 123_505 }, createdBy: { name: 'Ana' } })).not.toMatch(/margem|Ana|s1/i);
  });

  it('descrições de tabela e de simulação', () => {
    expect(describeRateTable({ name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96 })).toBe(
      'Tabela Normal · Banco Exemplo · 1,80% a.m. · 12–96 meses',
    );
    expect(describeRateTable({ name: 'Sem banco', bank: null, monthlyRateBps: 0, minTermMonths: 1, maxTermMonths: 12 })).toBe('Sem banco · 0,00% a.m. · 1–12 meses');
    expect(describeSimulationTerms(simulation)).toBe(brl('R$ 350,00 × 84 meses · 1,80% a.m.'));
  });

  it('produtos fora da simulação: a tela diz o porquê', () => {
    expect(describeUnsupportedProduct('PAYROLL_LOAN')).toBeNull();
    for (const product of ['CREDIT_CARD', 'BENEFIT', 'BENEFIT_PURCHASE', 'BENEFIT_WITHDRAWAL']) {
      const text = describeUnsupportedProduct(product);
      expect(text.title).toContain('ainda não tem simulação');
      expect(text.description).toContain('regra de cada banco');
    }
    expect(describeUnsupportedProduct('EVENTUAL').description).toBe('Nesta versão só o empréstimo consignado é simulado.');
  });

  it('recusas da API em texto para o atendente', () => {
    const error = (code, details) => ({ status: 422, payload: { success: false, error: { code, details } } });
    expect(describeSimulationError(error('INSTALLMENT_ABOVE_MARGIN', { marginAvailableCents: 90_000 }))).toBe(
      brl('A parcela passa da margem livre deste produto, que agora é R$ 900,00. Ajuste a parcela.'),
    );
    expect(describeSimulationError(error('TERM_OUTSIDE_RATE_TABLE', { minTermMonths: 12, maxTermMonths: 96 }))).toBe('Esta tabela aceita de 12 a 96 meses.');
    for (const code of ['MARGIN_UNAVAILABLE', 'PRODUCT_NOT_SUPPORTED', 'CONTACT_DECEASED', 'VINCULO_SUPPRESSED', 'RATE_TABLE_CHANGED', 'RATE_TABLE_INACTIVE', 'RATE_TABLE_NOT_FOUND']) {
      expect(describeSimulationError(error(code))).toEqual(expect.any(String));
    }
    expect(describeSimulationError(error('OUTRO'))).toBeNull();
    expect(describeSimulationError(new Error('x'))).toBeNull();
  });
});

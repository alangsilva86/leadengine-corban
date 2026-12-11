import { describe, expect, it } from 'vitest';

import { moneyVariables, numeroPorExtenso, parseReais, reaisPorExtenso } from './extenso';

describe('valores por extenso', () => {
  it.each([
    [0, 'zero'], [1, 'um'], [16, 'dezesseis'], [21, 'vinte e um'], [100, 'cem'], [101, 'cento e um'],
    [110, 'cento e dez'], [999, 'novecentos e noventa e nove'], [1_000, 'mil'], [1_001, 'mil e um'],
    [1_100, 'mil e cem'], [1_110, 'mil cento e dez'], [1_234, 'mil duzentos e trinta e quatro'],
    [2_000, 'dois mil'], [21_500, 'vinte e um mil e quinhentos'], [100_000, 'cem mil'],
    [1_000_000, 'um milhão'], [1_200_000, 'um milhão e duzentos mil'], [2_000_100, 'dois milhões e cem'],
    [1_234_567, 'um milhão duzentos e trinta e quatro mil quinhentos e sessenta e sete'],
    [3_000_000_000, 'três bilhões'],
  ])('%i → %s', (value, text) => {
    expect(numeroPorExtenso(value)).toBe(text);
  });

  it.each([
    [100, 'um real'], [1, 'um centavo'], [50, 'cinquenta centavos'], [1_050, 'dez reais e cinquenta centavos'],
    [123_456, 'mil duzentos e trinta e quatro reais e cinquenta e seis centavos'], [100_000, 'mil reais'],
    [100_000_000, 'um milhão de reais'], [250_000_000, 'dois milhões e quinhentos mil reais'], [0, 'zero reais'],
  ])('%i centavos → %s', (cents, text) => {
    expect(reaisPorExtenso(cents)).toBe(text);
  });

  it('recusa valor negativo ou quebrado', () => {
    expect(() => reaisPorExtenso(-1)).toThrow(RangeError);
    expect(() => reaisPorExtenso(1.5)).toThrow(RangeError);
  });
});

describe('texto em reais', () => {
  it.each([
    ['R$ 1.234,56', 123_456], ['R$\u00a01.234,56', 123_456], ['1.234,56', 123_456], ['1234,5', 123_450],
    ['R$ 800', 80_000], ['r$800,00', 80_000], ['R$ 1.234', 123_400], ['0,99', 99],
  ])('%s → %i centavos', (text, cents) => {
    expect(parseReais(text)).toBe(cents);
  });

  it('número sem R$ nem vírgula só conta em coluna com nome de dinheiro', () => {
    expect(parseReais('800')).toBeNull();
    expect(parseReais('1234.5')).toBeNull();
    expect(parseReais('800', { plainNumbers: true })).toBe(80_000);
    expect(parseReais('1234.5', { plainNumbers: true })).toBe(123_450);
  });

  it.each(['abc', '12/03/2026', '1.2.3', '-R$ 10,00', 'R$ 10,999', '123.456.789-00'])('%s não é dinheiro', (text) => {
    expect(parseReais(text, { plainNumbers: true })).toBeNull();
  });

  it('acha as colunas de dinheiro de uma planilha', () => {
    const rows = [
      { saque: 'R$ 1.200,00', matricula: '12345', margem_livre: '350.5', nome: 'Ana', vazio: '' },
      { saque: '', matricula: '67890', margem_livre: '80', nome: 'Bia', vazio: '' },
    ];
    expect(moneyVariables(['saque', 'matricula', 'margem_livre', 'nome', 'vazio'], rows)).toEqual(['saque', 'margem_livre']);
  });
});

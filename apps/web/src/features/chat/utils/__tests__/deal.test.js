import { describe, expect, it } from 'vitest';

import { centsToReais } from '@/features/margens/lib/money.js';

import { hasDealData, isDealRouteMissing, parseDealForm, toDealRequestBody } from '../deal.js';

describe('dados do negócio fechado', () => {
  it('lê o formulário em centavos inteiros e meses', () => {
    expect(parseDealForm({ installment: '435,10', netAmount: 'R$ 18.250,07', term: '84', product: 'PAYROLL_LOAN', bank: ' Banco Exemplo ' })).toEqual({
      deal: { installmentCents: 43510, releasedCents: 1825007, termMonths: 84, product: 'PAYROLL_LOAN', bank: 'Banco Exemplo' },
      errors: {},
    });
    expect(parseDealForm({})).toEqual({ deal: {}, errors: {} });
  });

  it('aponta o campo que não dá para ler e ignora produto fora da lista', () => {
    const { deal, errors } = parseDealForm({ installment: 'abc', netAmount: '10,999', term: '0', product: 'Consignado novo' });
    expect(deal).toEqual({});
    expect(Object.keys(errors).sort()).toEqual(['installment', 'netAmount', 'term']);
    expect(parseDealForm({ term: '181' }).errors.term).toBeTruthy();
    expect(parseDealForm({ term: '12.5' }).errors.term).toBeTruthy();
  });

  it('monta o corpo da rota só com o que foi preenchido, em reais exatos', () => {
    expect(toDealRequestBody({ installmentCents: 43510, releasedCents: 1825007, termMonths: 84, product: 'PAYROLL_LOAN', bank: 'Banco Exemplo' })).toEqual({
      installmentValue: 435.1,
      netValue: 18250.07,
      term: 84,
      product: 'PAYROLL_LOAN',
      bank: 'Banco Exemplo',
    });
    expect(toDealRequestBody({ termMonths: 60 })).toEqual({ term: 60 });
    expect(toDealRequestBody({})).toEqual({});
    expect(toDealRequestBody(undefined)).toEqual({});
    expect(hasDealData({})).toBe(false);
    expect(hasDealData({ term: 60 })).toBe(true);
  });

  it('a ida a reais e a volta do servidor (Math.round(reais * 100)) devolvem os mesmos centavos', () => {
    // Inclui os casos clássicos de erro binário (x,05 x,07 x,10 x,29 x,35 x,55 x,57) e valores grandes.
    const samples = [1, 5, 7, 10, 29, 35, 57, 105, 435, 1005, 43510, 100500, 1825007, 99999999, 2000000000];
    for (let cents = 0; cents <= 20000; cents += 1) samples.push(cents);
    for (const cents of samples) {
      expect(Math.round(centsToReais(cents) * 100)).toBe(cents);
    }
    expect(centsToReais(-3510)).toBe(-35.1);
    expect(centsToReais(12.5)).toBeNull();
    expect(centsToReais(null)).toBeNull();
  });

  it('reconhece a rota ausente', () => {
    expect(isDealRouteMissing({ status: 404 })).toBe(true);
    expect(isDealRouteMissing({ status: 400 })).toBe(false);
    expect(isDealRouteMissing(new Error('rede'))).toBe(false);
  });
});

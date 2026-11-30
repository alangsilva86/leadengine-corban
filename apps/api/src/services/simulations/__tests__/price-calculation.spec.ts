import { describe, expect, it } from 'vitest';
import {
  CREDIT_SIMULATION_DISCLAIMER,
  CREDIT_SIMULATION_LIMITS,
  CREDIT_SIMULATION_NOT_INCLUDED,
  MARGIN_STALE_AFTER_DAYS,
  SIMULATED_MARGIN_PRODUCTS,
  checkPayrollLoanInput,
  installmentForReleasedAmount,
  isMarginReadingStale,
  isSimulatedMarginProduct,
  marginReadingAgeDays,
  simulatePayrollLoan,
} from '@ticketz/contracts';

/**
 * Cálculo da simulação (packages/contracts/src/credit-simulation.ts): Tabela Price em centavos inteiros.
 * Os casos "conferidos à mão" trazem a conta no comentário; os demais são propriedades verificadas por um caminho
 * independente (amortização mês a mês, em inteiros).
 */

const { maxInstallmentCents, maxTermMonths, maxMonthlyRateBps } = CREDIT_SIMULATION_LIMITS;

/** Gerador determinístico (mulberry32): os mesmos casos em toda execução. */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (random: () => number, min: number, max: number) => min + Math.floor(random() * (max - min + 1));

/**
 * Verificação independente: amortiza o valor `principalCents` mês a mês com a parcela dada e devolve o sinal do
 * saldo final (escalado por 10000^n para não haver fração). Saldo ≤ 0 = as parcelas quitam a dívida.
 *   saldo(k+1) = saldo(k) × (1 + i) − parcela
 */
const finalBalanceSign = (principalCents: number, installmentCents: number, termMonths: number, monthlyRateBps: number): number => {
  const growth = BigInt(10_000 + monthlyRateBps);
  const scale = BigInt(10_000);
  let balance = BigInt(principalCents);
  let unit = BigInt(1);
  for (let month = 0; month < termMonths; month += 1) {
    unit *= scale;
    balance = balance * growth - BigInt(installmentCents) * unit;
  }
  return balance > BigInt(0) ? 1 : balance < BigInt(0) ? -1 : 0;
};

describe('simulatePayrollLoan — casos conferidos à mão', () => {
  it('1 parcela de R$ 100,00 a 2,00% a.m.: 100 / 1,02 = 98,0392… → R$ 98,03 (para baixo)', () => {
    expect(simulatePayrollLoan({ installmentCents: 10_000, termMonths: 1, monthlyRateBps: 200 })).toEqual({
      installmentCents: 10_000,
      termMonths: 1,
      monthlyRateBps: 200,
      releasedCents: 9_803,
      totalPaidCents: 10_000,
      totalInterestCents: 197,
    });
  });

  it('2 parcelas de R$ 121,00 a 10,00% a.m.: 121/1,1 + 121/1,21 = 110 + 100 = R$ 210,00 exatos', () => {
    expect(simulatePayrollLoan({ installmentCents: 12_100, termMonths: 2, monthlyRateBps: 1_000 })).toMatchObject({
      releasedCents: 21_000,
      totalPaidCents: 24_200,
      totalInterestCents: 3_200,
    });
  });

  it('3 parcelas de R$ 100,00 a 1,00% a.m.: 30301000000/1030301 = 29409,85… centavos → R$ 294,09', () => {
    // 100/1,01 + 100/1,0201 + 100/1,030301 = 99,0099 + 98,0296 + 97,0590 = 294,0985
    expect(simulatePayrollLoan({ installmentCents: 10_000, termMonths: 3, monthlyRateBps: 100 }).releasedCents).toBe(29_409);
  });

  it('12 parcelas de R$ 1.000,00 a 1,00% a.m.: fator de valor presente 11,25507747 → R$ 11.255,07', () => {
    expect(simulatePayrollLoan({ installmentCents: 100_000, termMonths: 12, monthlyRateBps: 100 })).toMatchObject({
      releasedCents: 1_125_507,
      totalPaidCents: 1_200_000,
      totalInterestCents: 74_493,
    });
  });

  it('caso típico de consignado: R$ 350,00 em 84 meses a 1,80% a.m. → R$ 15.099,52 (total R$ 29.400,00)', () => {
    // Fator (1 − 1,018^−84) / 0,018 = 43,14148690…; 350 × 43,14148690 = 15.099,5204…
    expect(simulatePayrollLoan({ installmentCents: 35_000, termMonths: 84, monthlyRateBps: 180 })).toMatchObject({
      releasedCents: 1_509_952,
      totalPaidCents: 2_940_000,
      totalInterestCents: 1_430_048,
    });
    expect(simulatePayrollLoan({ installmentCents: 100_000, termMonths: 84, monthlyRateBps: 180 }).releasedCents).toBe(4_314_148);
    expect(simulatePayrollLoan({ installmentCents: 50_000, termMonths: 96, monthlyRateBps: 166 }).releasedCents).toBe(2_391_962);
    expect(simulatePayrollLoan({ installmentCents: 42_017, termMonths: 120, monthlyRateBps: 214 }).releasedCents).toBe(1_808_704);
  });
});

describe('simulatePayrollLoan — arredondamento e precisão', () => {
  it('resultado exato continua exato, sem perder um centavo para o ponto flutuante', () => {
    // 26,01 = 25 × 1,02²  →  26,01/1,02 + 26,01/1,0404 = 25,50 + 25,00 = 50,50
    expect(simulatePayrollLoan({ installmentCents: 2_601, termMonths: 2, monthlyRateBps: 200 }).releasedCents).toBe(5_050);
    // 1.326,51 = 1.250 × 1,02³  →  1.300,50 + 1.275,00 + 1.250,00 = 3.825,50
    expect(simulatePayrollLoan({ installmentCents: 132_651, termMonths: 3, monthlyRateBps: 200 }).releasedCents).toBe(382_550);
    expect(simulatePayrollLoan({ installmentCents: 265_302, termMonths: 3, monthlyRateBps: 200 }).releasedCents).toBe(765_100);
  });

  it('a mesma conta em double erra o centavo nesses casos (é por isso que o cálculo usa inteiros)', () => {
    const naive = (installmentCents: number, termMonths: number, monthlyRateBps: number): number[] => {
      const rate = monthlyRateBps / 10_000;
      return [
        Math.floor((installmentCents * (1 - (1 + rate) ** -termMonths)) / rate),
        Math.floor((installmentCents * ((1 + rate) ** termMonths - 1)) / (rate * (1 + rate) ** termMonths)),
      ];
    };
    const exactCases: [number, number, number][] = [
      [2_601, 2, 200],
      [5_202, 2, 200],
      [132_651, 3, 200],
      [265_302, 3, 200],
      [530_604, 3, 200],
    ];
    const wrong = exactCases.filter(([installmentCents, termMonths, monthlyRateBps]) => {
      const exact = simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps }).releasedCents;
      return naive(installmentCents, termMonths, monthlyRateBps).some((value) => value !== exact);
    });
    expect(wrong.length).toBeGreaterThan(0);
  });

  it('o valor liberado é sempre arredondado para baixo: quita com a parcela, e um centavo a mais já não quita', () => {
    const random = prng(20270307);
    for (let index = 0; index < 400; index += 1) {
      const installmentCents = between(random, 1, maxInstallmentCents);
      const termMonths = between(random, 1, maxTermMonths);
      const monthlyRateBps = between(random, 1, maxMonthlyRateBps);
      const { releasedCents } = simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps });
      const context = { installmentCents, termMonths, monthlyRateBps, releasedCents };
      expect({ ...context, sign: finalBalanceSign(releasedCents, installmentCents, termMonths, monthlyRateBps) <= 0 }).toEqual({ ...context, sign: true });
      expect({ ...context, sign: finalBalanceSign(releasedCents + 1, installmentCents, termMonths, monthlyRateBps) > 0 }).toEqual({ ...context, sign: true });
    }
  });

  it('total pago = parcela × prazo e juros = total − liberado, sempre inteiros e nunca negativos', () => {
    const random = prng(11);
    for (let index = 0; index < 400; index += 1) {
      const input = {
        installmentCents: between(random, 1, maxInstallmentCents),
        termMonths: between(random, 1, maxTermMonths),
        monthlyRateBps: between(random, 0, maxMonthlyRateBps),
      };
      const result = simulatePayrollLoan(input);
      expect(result.totalPaidCents).toBe(input.installmentCents * input.termMonths);
      expect(result.totalInterestCents).toBe(result.totalPaidCents - result.releasedCents);
      expect(result.totalInterestCents).toBeGreaterThanOrEqual(0);
      for (const value of [result.releasedCents, result.totalPaidCents, result.totalInterestCents]) {
        expect(Number.isSafeInteger(value)).toBe(true);
      }
      // Com juros, o liberado é estritamente menor que o total (a não ser que a parcela seja pequena demais para aparecer).
      if (input.monthlyRateBps > 0) expect(result.releasedCents).toBeLessThan(result.totalPaidCents);
    }
  });

  it('é monotônico: mais parcela ou mais prazo liberam mais (ou igual); mais taxa libera menos (ou igual)', () => {
    const random = prng(5);
    for (let index = 0; index < 300; index += 1) {
      const installmentCents = between(random, 1, maxInstallmentCents - 1);
      const termMonths = between(random, 1, maxTermMonths - 1);
      const monthlyRateBps = between(random, 0, maxMonthlyRateBps - 1);
      const base = simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps }).releasedCents;
      expect(simulatePayrollLoan({ installmentCents: installmentCents + 1, termMonths, monthlyRateBps }).releasedCents).toBeGreaterThanOrEqual(base);
      expect(simulatePayrollLoan({ installmentCents, termMonths: termMonths + 1, monthlyRateBps }).releasedCents).toBeGreaterThanOrEqual(base);
      expect(simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps: monthlyRateBps + 1 }).releasedCents).toBeLessThanOrEqual(base);
    }
  });
});

describe('simulatePayrollLoan — taxa zero e limites', () => {
  it('taxa zero: o liberado é parcela × prazo e não há juros', () => {
    expect(simulatePayrollLoan({ installmentCents: 35_000, termMonths: 84, monthlyRateBps: 0 })).toEqual({
      installmentCents: 35_000,
      termMonths: 84,
      monthlyRateBps: 0,
      releasedCents: 2_940_000,
      totalPaidCents: 2_940_000,
      totalInterestCents: 0,
    });
    expect(simulatePayrollLoan({ installmentCents: 1, termMonths: 1, monthlyRateBps: 0 }).releasedCents).toBe(1);
  });

  it('extremos aceitos: menor e maior parcela, prazo e taxa (o total cabe num INTEGER do banco)', () => {
    // R$ 0,01 em 1 mês a 0,01%: 1/1,0001 = 0,9999 centavo → 0 (arredonda para baixo).
    expect(simulatePayrollLoan({ installmentCents: 1, termMonths: 1, monthlyRateBps: 1 })).toMatchObject({ releasedCents: 0, totalInterestCents: 1 });
    // Maior tudo: 100.000,00 × 180 meses a 10% a.m. → perpetuidade 1.000.000,00 menos o que falta: 999.999,96.
    const largest = simulatePayrollLoan({ installmentCents: maxInstallmentCents, termMonths: maxTermMonths, monthlyRateBps: maxMonthlyRateBps });
    expect(largest).toMatchObject({ releasedCents: 99_999_996, totalPaidCents: 1_800_000_000, totalInterestCents: 1_700_000_004 });
    expect(simulatePayrollLoan({ installmentCents: maxInstallmentCents, termMonths: maxTermMonths, monthlyRateBps: 1 }).releasedCents).toBe(1_783_808_375);
    expect(largest.totalPaidCents).toBeLessThanOrEqual(2_147_483_647);
    expect(CREDIT_SIMULATION_LIMITS).toEqual({
      minInstallmentCents: 1,
      maxInstallmentCents: 10_000_000,
      minTermMonths: 1,
      maxTermMonths: 180,
      minMonthlyRateBps: 0,
      maxMonthlyRateBps: 1_000,
    });
    expect(Object.isFrozen(CREDIT_SIMULATION_LIMITS)).toBe(true);
  });

  it('recusa (RangeError) o que está fora dos limites ou não é inteiro, dizendo qual entrada', () => {
    const valid = { installmentCents: 35_000, termMonths: 84, monthlyRateBps: 180 };
    const invalid: [Record<string, unknown>, string][] = [
      [{ installmentCents: 0 }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: -1 }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: maxInstallmentCents + 1 }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: 350.5 }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: Number.NaN }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: Number.POSITIVE_INFINITY }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: '35000' }, 'INSTALLMENT_INVALID'],
      [{ installmentCents: null }, 'INSTALLMENT_INVALID'],
      [{ termMonths: 0 }, 'TERM_INVALID'],
      [{ termMonths: maxTermMonths + 1 }, 'TERM_INVALID'],
      [{ termMonths: 12.5 }, 'TERM_INVALID'],
      [{ termMonths: undefined }, 'TERM_INVALID'],
      [{ monthlyRateBps: -1 }, 'RATE_INVALID'],
      [{ monthlyRateBps: maxMonthlyRateBps + 1 }, 'RATE_INVALID'],
      [{ monthlyRateBps: 1.8 }, 'RATE_INVALID'],
      [{ monthlyRateBps: '180' }, 'RATE_INVALID'],
    ];
    for (const [override, issue] of invalid) {
      const input = { ...valid, ...override };
      expect(checkPayrollLoanInput(input)).toEqual([issue]);
      expect(() => simulatePayrollLoan(input as never)).toThrow(RangeError);
      expect(() => simulatePayrollLoan(input as never)).toThrow(issue);
    }
    expect(checkPayrollLoanInput(valid)).toEqual([]);
    expect(checkPayrollLoanInput({})).toEqual(['INSTALLMENT_INVALID', 'TERM_INVALID', 'RATE_INVALID']);
  });
});

describe('installmentForReleasedAmount — caminho inverso', () => {
  it('casos conferidos à mão, arredondando a parcela para cima', () => {
    // R$ 210,00 em 2× a 10%: parcela exata 121,00.
    expect(installmentForReleasedAmount({ releasedCents: 21_000, termMonths: 2, monthlyRateBps: 1_000 })).toBe(12_100);
    // R$ 210,01: a parcela exata passa de 121,00 por uma fração de centavo → 121,01.
    expect(installmentForReleasedAmount({ releasedCents: 21_001, termMonths: 2, monthlyRateBps: 1_000 })).toBe(12_101);
    // R$ 10.000,00 em 84× a 1,80%: 10.000 / 43,14148690 = 231,795… → R$ 231,80.
    expect(installmentForReleasedAmount({ releasedCents: 1_000_000, termMonths: 84, monthlyRateBps: 180 })).toBe(23_180);
    // Taxa zero: 5.000,00 / 12 = 416,666… → 416,67; 5.000,04 / 12 = 416,67 exatos.
    expect(installmentForReleasedAmount({ releasedCents: 500_000, termMonths: 12, monthlyRateBps: 0 })).toBe(41_667);
    expect(installmentForReleasedAmount({ releasedCents: 500_004, termMonths: 12, monthlyRateBps: 0 })).toBe(41_667);
    expect(installmentForReleasedAmount({ releasedCents: 500_005, termMonths: 12, monthlyRateBps: 0 })).toBe(41_668);
    expect(installmentForReleasedAmount({ releasedCents: 1, termMonths: 180, monthlyRateBps: 1_000 })).toBe(1);
  });

  it('ida e volta: a parcela calculada libera pelo menos o valor desejado, e um centavo a menos de parcela não libera', () => {
    const random = prng(42);
    for (let index = 0; index < 400; index += 1) {
      const termMonths = between(random, 1, maxTermMonths);
      const monthlyRateBps = between(random, 0, maxMonthlyRateBps);
      const ceiling = simulatePayrollLoan({ installmentCents: maxInstallmentCents, termMonths, monthlyRateBps }).releasedCents;
      const releasedCents = between(random, 1, ceiling);
      const installmentCents = installmentForReleasedAmount({ releasedCents, termMonths, monthlyRateBps });
      const context = { releasedCents, termMonths, monthlyRateBps, installmentCents };
      expect({ ...context, enough: simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps }).releasedCents >= releasedCents }).toEqual({ ...context, enough: true });
      if (installmentCents > 1) {
        const less = simulatePayrollLoan({ installmentCents: installmentCents - 1, termMonths, monthlyRateBps }).releasedCents;
        expect({ ...context, minimal: less < releasedCents }).toEqual({ ...context, minimal: true });
      }
    }
  });

  it('volta e ida: a parcela que paga o valor liberado por uma parcela nunca é maior que ela', () => {
    const random = prng(99);
    for (let index = 0; index < 400; index += 1) {
      const installmentCents = between(random, 1, maxInstallmentCents);
      const termMonths = between(random, 1, maxTermMonths);
      const monthlyRateBps = between(random, 0, maxMonthlyRateBps);
      const { releasedCents } = simulatePayrollLoan({ installmentCents, termMonths, monthlyRateBps });
      if (releasedCents === 0) continue;
      const back = installmentForReleasedAmount({ releasedCents, termMonths, monthlyRateBps });
      expect({ installmentCents, termMonths, monthlyRateBps, ok: back <= installmentCents }).toEqual({ installmentCents, termMonths, monthlyRateBps, ok: true });
      // E a parcela recalculada libera exatamente o mesmo valor (ou mais): é equivalente para o cliente.
      expect(simulatePayrollLoan({ installmentCents: back, termMonths, monthlyRateBps }).releasedCents).toBeGreaterThanOrEqual(releasedCents);
    }
  });

  it('recusa valor não inteiro ou não positivo, prazo/taxa inválidos e valor que exigiria parcela acima do limite', () => {
    const terms = { termMonths: 84, monthlyRateBps: 180 };
    for (const releasedCents of [0, -100, 10.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => installmentForReleasedAmount({ releasedCents, ...terms })).toThrow(RangeError);
    }
    expect(() => installmentForReleasedAmount({ releasedCents: '1000' as never, ...terms })).toThrow(RangeError);
    expect(() => installmentForReleasedAmount({ releasedCents: 100_000, termMonths: 0, monthlyRateBps: 180 })).toThrow('TERM_INVALID');
    expect(() => installmentForReleasedAmount({ releasedCents: 100_000, termMonths: 84, monthlyRateBps: 1_001 })).toThrow('RATE_INVALID');
    // 1 mês sem juros: a parcela é o próprio valor; acima de R$ 100.000,00 de parcela não simula.
    expect(installmentForReleasedAmount({ releasedCents: maxInstallmentCents, termMonths: 1, monthlyRateBps: 0 })).toBe(maxInstallmentCents);
    expect(() => installmentForReleasedAmount({ releasedCents: maxInstallmentCents + 1, termMonths: 1, monthlyRateBps: 0 })).toThrow(RangeError);
  });
});

describe('produtos simulados, margem desatualizada e o que o cálculo não inclui', () => {
  it('só o empréstimo consignado é simulado nesta versão', () => {
    expect([...SIMULATED_MARGIN_PRODUCTS]).toEqual(['PAYROLL_LOAN']);
    expect(isSimulatedMarginProduct('PAYROLL_LOAN')).toBe(true);
    for (const product of ['CREDIT_CARD', 'BENEFIT', 'BENEFIT_PURCHASE', 'BENEFIT_WITHDRAWAL', 'EVENTUAL', 'payroll_loan', '', null, undefined, 1]) {
      expect(isSimulatedMarginProduct(product)).toBe(false);
    }
  });

  it('margem lida há mais de 30 dias inteiros é desatualizada (a mesma conta do cartão de margem)', () => {
    const now = Date.parse('2027-03-31T12:00:00.000Z');
    const daysAgo = (days: number, extraMs = 0) => new Date(now - days * 86_400_000 - extraMs);
    expect(MARGIN_STALE_AFTER_DAYS).toBe(30);
    expect(marginReadingAgeDays(daysAgo(0), now)).toBe(0);
    expect(marginReadingAgeDays(daysAgo(30, 23 * 3_600_000), now)).toBe(30);
    expect(isMarginReadingStale(daysAgo(30), now)).toBe(false);
    expect(isMarginReadingStale(daysAgo(30, 23 * 3_600_000), now)).toBe(false);
    expect(isMarginReadingStale(daysAgo(31), now)).toBe(true);
    expect(isMarginReadingStale(daysAgo(400), new Date(now))).toBe(true);
    // Leitura "no futuro" (relógios diferentes) conta como de hoje.
    expect(marginReadingAgeDays(new Date(now + 60_000), now)).toBe(0);
    expect(isMarginReadingStale(daysAgo(31).getTime(), now)).toBe(true);
  });

  it('o texto do que NÃO está incluído cita IOF, seguro, tarifas e CET, e remete à proposta do banco', () => {
    expect([...CREDIT_SIMULATION_NOT_INCLUDED]).toEqual(['IOF', 'seguro prestamista', 'tarifas', 'CET (custo efetivo total)']);
    for (const term of ['IOF', 'seguro', 'tarifas', 'CET', 'proposta do banco']) {
      expect(CREDIT_SIMULATION_DISCLAIMER).toContain(term);
    }
  });
});

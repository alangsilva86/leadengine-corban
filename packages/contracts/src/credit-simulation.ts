/**
 * Simulação de crédito consignado — o mesmo cálculo na API (que grava) e no web (resultado ao vivo).
 *
 * Só funções puras e constantes, sem dependências. Todo dinheiro é em CENTAVOS INTEIROS e a taxa mensal em
 * PONTOS-BASE (1,80% a.m. = 180). A conta é feita com inteiros de precisão arbitrária (BigInt), como uma fração
 * exata, e só o resultado final é arredondado: não há ponto flutuante em nenhum passo, então não existe erro
 * acumulado de potência ou de divisão.
 */

/** Produtos de margem que têm simulação nesta versão. Cartões ficam fora: limite e saque dependem de cada banco. */
export const SIMULATED_MARGIN_PRODUCTS = ['PAYROLL_LOAN'] as const;
export type SimulatedMarginProduct = (typeof SIMULATED_MARGIN_PRODUCTS)[number];

export const isSimulatedMarginProduct = (value: unknown): value is SimulatedMarginProduct =>
  typeof value === 'string' && (SIMULATED_MARGIN_PRODUCTS as readonly string[]).includes(value);

/**
 * Limites de sanidade das entradas (não são regra de banco: a regra de cada banco é a tabela de taxa do tenant).
 * Com eles, parcela × prazo nunca passa de 1.800.000.000 centavos — cabe numa coluna INTEGER do PostgreSQL.
 */
export const CREDIT_SIMULATION_LIMITS = Object.freeze({
  /** R$ 0,01. */
  minInstallmentCents: 1,
  /** R$ 100.000,00 por mês. */
  maxInstallmentCents: 10_000_000,
  minTermMonths: 1,
  maxTermMonths: 180,
  /** Taxa zero é aceita (parcelamento sem juros): o valor liberado é parcela × prazo. */
  minMonthlyRateBps: 0,
  /** 10,00% ao mês. */
  maxMonthlyRateBps: 1_000,
});

/** Margem lida há mais do que isto (em dias inteiros) é tratada como desatualizada: simula, mas fica marcado. */
export const MARGIN_STALE_AFTER_DAYS = 30;

const DAY_MS = 86_400_000;

/** Dias inteiros desde a leitura da margem (nunca negativo). É a mesma conta que o cartão de margem mostra. */
export const marginReadingAgeDays = (observedAt: Date | number, now: Date | number = Date.now()): number => {
  const observed = typeof observedAt === 'number' ? observedAt : observedAt.getTime();
  const reference = typeof now === 'number' ? now : now.getTime();
  return Math.max(0, Math.floor((reference - observed) / DAY_MS));
};

export const isMarginReadingStale = (observedAt: Date | number, now: Date | number = Date.now()): boolean =>
  marginReadingAgeDays(observedAt, now) > MARGIN_STALE_AFTER_DAYS;

/** O que a simulação NÃO inclui, em texto para a tela e para o resumo enviado ao cliente. */
export const CREDIT_SIMULATION_NOT_INCLUDED = ['IOF', 'seguro prestamista', 'tarifas', 'CET (custo efetivo total)'] as const;

export const CREDIT_SIMULATION_DISCLAIMER =
  'Estimativa pela Tabela Price, só com a taxa de juros. Não inclui IOF, seguro prestamista, tarifas nem o CET. O valor final é sempre o da proposta do banco.';

export type PayrollLoanTerms = {
  /** Prazo em meses (parcelas mensais, a primeira um mês depois da liberação). */
  termMonths: number;
  /** Taxa de juros mensal em pontos-base (1,80% a.m. = 180). */
  monthlyRateBps: number;
};

export type PayrollLoanSimulationInput = PayrollLoanTerms & {
  /** Parcela mensal em centavos. */
  installmentCents: number;
};

export type PayrollLoanSimulation = PayrollLoanSimulationInput & {
  /** Valor liberado ao cliente, em centavos, arredondado PARA BAIXO. */
  releasedCents: number;
  /** Soma das parcelas: parcela × prazo. */
  totalPaidCents: number;
  /** Juros totais: total pago − valor liberado. */
  totalInterestCents: number;
};

export type SimulationInputIssue = 'INSTALLMENT_INVALID' | 'TERM_INVALID' | 'RATE_INVALID';

const isIntegerBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

const checkTerms = (terms: { termMonths?: unknown; monthlyRateBps?: unknown }): SimulationInputIssue[] => {
  const issues: SimulationInputIssue[] = [];
  if (!isIntegerBetween(terms.termMonths, CREDIT_SIMULATION_LIMITS.minTermMonths, CREDIT_SIMULATION_LIMITS.maxTermMonths)) {
    issues.push('TERM_INVALID');
  }
  if (!isIntegerBetween(terms.monthlyRateBps, CREDIT_SIMULATION_LIMITS.minMonthlyRateBps, CREDIT_SIMULATION_LIMITS.maxMonthlyRateBps)) {
    issues.push('RATE_INVALID');
  }
  return issues;
};

/**
 * Confere as entradas sem lançar: lista vazia = pode simular. Só aceita inteiros dentro de
 * `CREDIT_SIMULATION_LIMITS` (nada de fração de centavo, de mês ou de ponto-base).
 */
export const checkPayrollLoanInput = (input: {
  installmentCents?: unknown;
  termMonths?: unknown;
  monthlyRateBps?: unknown;
}): SimulationInputIssue[] => {
  const issues: SimulationInputIssue[] = [];
  if (!isIntegerBetween(input.installmentCents, CREDIT_SIMULATION_LIMITS.minInstallmentCents, CREDIT_SIMULATION_LIMITS.maxInstallmentCents)) {
    issues.push('INSTALLMENT_INVALID');
  }
  return [...issues, ...checkTerms(input)];
};

const BPS_DENOMINATOR = BigInt(10_000);
const ZERO = BigInt(0);
const ONE = BigInt(1);

/**
 * Fator da Tabela Price como fração exata `numerator / denominator`:
 *
 *   valor liberado = parcela × (1 − (1 + i)^−n) / i
 *
 * Com i = bps / 10.000, B = 10.000 + bps e D = 10.000, isso é
 *
 *   valor liberado = parcela × D × (B^n − D^n) / (bps × B^n)
 *
 * — só multiplicações e uma divisão de inteiros.
 */
const priceFactor = ({ termMonths, monthlyRateBps }: PayrollLoanTerms): { numerator: bigint; denominator: bigint } => {
  if (monthlyRateBps === 0) {
    return { numerator: BigInt(termMonths), denominator: ONE };
  }
  const rate = BigInt(monthlyRateBps);
  const months = BigInt(termMonths);
  const grown = (BPS_DENOMINATOR + rate) ** months;
  const flat = BPS_DENOMINATOR ** months;
  return { numerator: BPS_DENOMINATOR * (grown - flat), denominator: rate * grown };
};

const describeIssues = (issues: readonly SimulationInputIssue[]): string => `Entrada inválida para a simulação: ${issues.join(', ')}.`;

/**
 * Empréstimo consignado pela Tabela Price (parcelas mensais iguais, juros compostos mensais, primeira parcela um
 * mês depois da liberação): dada a PARCELA, quanto é liberado.
 *
 *   valor liberado = ⌊ parcela × (1 − (1 + i)^−n) / i ⌋      (centavos, arredondado para baixo)
 *   total pago     = parcela × n
 *   juros totais   = total pago − valor liberado
 *
 * Taxa zero: valor liberado = parcela × n.
 *
 * O QUE ESTE CÁLCULO NÃO INCLUI — e por isso o resultado é uma estimativa, nunca uma oferta:
 *   - IOF (o imposto reduz o valor que chega ao cliente ou entra no financiado, conforme o banco);
 *   - seguro prestamista;
 *   - tarifas (cadastro, TAC e semelhantes);
 *   - CET: a taxa usada é só a de juros da tabela, não o custo efetivo total;
 *   - carência e dias corridos até o primeiro desconto em folha (pro rata), que mudam o valor em alguns bancos;
 *   - regras de idade, prazo e coeficiente de cada banco/convênio.
 * O valor final é SEMPRE o da proposta do banco.
 *
 * Lança `RangeError` se alguma entrada não for um inteiro dentro de `CREDIT_SIMULATION_LIMITS`
 * (use `checkPayrollLoanInput` para conferir antes, sem exceção).
 */
export const simulatePayrollLoan = (input: PayrollLoanSimulationInput): PayrollLoanSimulation => {
  const issues = checkPayrollLoanInput(input);
  if (issues.length > 0) {
    throw new RangeError(describeIssues(issues));
  }
  const { installmentCents, termMonths, monthlyRateBps } = input;
  const { numerator, denominator } = priceFactor(input);
  // Divisão de BigInt positivos trunca: é o arredondamento para baixo.
  const releasedCents = Number((BigInt(installmentCents) * numerator) / denominator);
  const totalPaidCents = installmentCents * termMonths;
  return {
    installmentCents,
    termMonths,
    monthlyRateBps,
    releasedCents,
    totalPaidCents,
    totalInterestCents: totalPaidCents - releasedCents,
  };
};

/**
 * Caminho inverso: dado o VALOR DESEJADO, a menor parcela inteira (em centavos) que libera pelo menos esse valor
 * — isto é, a parcela exata arredondada PARA CIMA:
 *
 *   parcela = ⌈ valor × i / (1 − (1 + i)^−n) ⌉        (taxa zero: ⌈ valor / n ⌉)
 *
 * Garantias (ida e volta), para qualquer prazo e taxa válidos:
 *   simulatePayrollLoan({ installmentCents: installmentForReleasedAmount(v), … }).releasedCents ≥ v
 *   installmentForReleasedAmount({ releasedCents: simulatePayrollLoan(p).releasedCents, … }) ≤ p
 *
 * Valem as mesmas exclusões de `simulatePayrollLoan` (IOF, seguro, tarifas, CET). Lança `RangeError` para valor
 * que não seja inteiro positivo, prazo ou taxa fora dos limites, ou quando a parcela necessária passaria de
 * `CREDIT_SIMULATION_LIMITS.maxInstallmentCents`.
 */
export const installmentForReleasedAmount = ({
  releasedCents,
  termMonths,
  monthlyRateBps,
}: PayrollLoanTerms & { releasedCents: number }): number => {
  const issues = checkTerms({ termMonths, monthlyRateBps });
  if (issues.length > 0) {
    throw new RangeError(describeIssues(issues));
  }
  if (typeof releasedCents !== 'number' || !Number.isSafeInteger(releasedCents) || releasedCents < 1) {
    throw new RangeError('O valor desejado precisa ser um inteiro positivo de centavos.');
  }
  const { numerator, denominator } = priceFactor({ termMonths, monthlyRateBps });
  const scaled = BigInt(releasedCents) * denominator;
  const quotient = scaled / numerator;
  const installment = scaled % numerator === ZERO ? quotient : quotient + ONE;
  if (installment > BigInt(CREDIT_SIMULATION_LIMITS.maxInstallmentCents)) {
    throw new RangeError('O valor desejado exige uma parcela acima do limite da simulação.');
  }
  return Number(installment);
};

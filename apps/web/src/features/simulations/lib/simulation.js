import {
  CREDIT_SIMULATION_LIMITS,
  checkPayrollLoanInput,
  installmentForReleasedAmount,
  isSimulatedMarginProduct,
  simulatePayrollLoan,
} from '@ticketz/contracts';

import { formatDayTime, getMarginProductLabel } from '@/features/margens/lib/margins.js';
import { formatCentsBRL, parseBRLToCents } from '@/features/margens/lib/money.js';

/**
 * Simulação de crédito consignado na tela. O cálculo é o mesmo da API (`@ticketz/contracts`, Tabela Price em
 * centavos inteiros): o resultado ao vivo é o que o servidor vai gravar. Aqui ficam só a leitura do que o atendente
 * digita, os textos e o resumo que vai para o campo de mensagem.
 */

export const DEFAULT_TERM_MONTHS = 84;

/** Produtos de cartão que precisam de uma regra de saque disponível para o vínculo. */
const CARD_PRODUCTS = new Set(['CREDIT_CARD', 'BENEFIT', 'BENEFIT_PURCHASE', 'BENEFIT_WITHDRAWAL']);

/** `null` quando o produto é simulado; senão o porquê, em texto para a tela. */
export const describeUnsupportedProduct = (product) => {
  if (isSimulatedMarginProduct(product)) return null;
  const label = getMarginProductLabel(product);
  return CARD_PRODUCTS.has(String(product ?? '').toUpperCase())
    ? {
        title: `${label} ainda não tem simulação`,
        description:
          'O limite do cartão e o valor do saque dependem da regra de cada banco. Este produto precisa de uma tabela de saque compatível com o vínculo.',
      }
    : {
        title: `${label} ainda não tem simulação`,
        description: 'Este produto ainda não tem uma tabela de simulação.',
      };
};

/* ------------------------------------------------------------------------------------------------
 * Taxa: pontos-base ↔ texto ("1,80")
 * ---------------------------------------------------------------------------------------------- */

/** 180 → "1,80" (sem ponto flutuante: é só reposicionar a vírgula). */
export const formatRateBps = (bps) => {
  if (typeof bps !== 'number' || !Number.isSafeInteger(bps) || bps < 0) return null;
  const digits = String(bps).padStart(3, '0');
  return `${digits.slice(0, -2)},${digits.slice(-2)}`;
};

export const formatRateLabel = (bps) => {
  const text = formatRateBps(bps);
  return text === null ? null : `${text}% a.m.`;
};

/**
 * Texto digitado ("1,8", "1.80", "2", "1,80%") → pontos-base inteiros.
 * `null` para vazio, `undefined` quando não é uma taxa com até 2 casas decimais.
 */
export const parseRateToBps = (value) => {
  const raw = String(value ?? '').replace(/%/g, '').replace(/\s+/g, '');
  if (!raw) return null;
  const match = /^(\d{1,3})(?:[.,](\d{1,2}))?$/.exec(raw);
  if (!match) return undefined;
  return Number.parseInt(match[1], 10) * 100 + Number.parseInt((match[2] ?? '').padEnd(2, '0'), 10);
};

/** Prazo digitado → meses inteiros (`null` vazio, `undefined` inválido). */
export const parseTermMonths = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  return /^\d{1,3}$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
};

/** Centavos → "1.234,56" (sem o "R$"), para preencher o campo de valor. */
export const formatCentsInput = (cents) => {
  const formatted = formatCentsBRL(cents);
  // `\s` cobre o espaço não separável que vem depois de "R$".
  return formatted === null ? '' : formatted.replace(/^R\$\s*/u, '');
};

/* ------------------------------------------------------------------------------------------------
 * Avaliação do formulário (resultado ao vivo e bloqueios)
 * ---------------------------------------------------------------------------------------------- */

const { maxInstallmentCents, minTermMonths, maxTermMonths, maxMonthlyRateBps } = CREDIT_SIMULATION_LIMITS;

/**
 * Lê o formulário e devolve o resultado ao vivo ou o que impede a simulação.
 *   errors.installment / errors.term / errors.rate   texto do problema em cada campo (ou ausente)
 *   aboveMargin                                       a parcela passa da margem livre (bloqueia salvar)
 *   result                                            `simulatePayrollLoan(...)` quando tudo é válido
 */
export const evaluateSimulationForm = ({ installmentText, termText, rateText, rateTable = null, marginAvailableCents }) => {
  const errors = {};

  const installmentCents = parseBRLToCents(installmentText);
  if (installmentCents === null) errors.installment = 'Informe a parcela.';
  else if (installmentCents === undefined) errors.installment = 'Informe a parcela em reais, como 350,00.';
  else if (installmentCents < 1) errors.installment = 'A parcela precisa ser maior que zero.';
  else if (installmentCents > maxInstallmentCents) errors.installment = `A parcela máxima da simulação é ${formatCentsBRL(maxInstallmentCents)}.`;

  const termMonths = parseTermMonths(termText);
  const termMin = rateTable ? Math.max(minTermMonths, rateTable.minTermMonths) : minTermMonths;
  const termMax = rateTable ? Math.min(maxTermMonths, rateTable.maxTermMonths) : maxTermMonths;
  if (termMonths === null) errors.term = 'Informe o prazo em meses.';
  else if (termMonths === undefined) errors.term = 'Informe o prazo em meses inteiros, como 84.';
  else if (termMonths < termMin || termMonths > termMax) {
    errors.term = rateTable
      ? `A tabela ${rateTable.name} aceita de ${termMin} a ${termMax} meses.`
      : `O prazo vai de ${termMin} a ${termMax} meses.`;
  }

  let monthlyRateBps = null;
  if (rateTable) {
    monthlyRateBps = rateTable.monthlyRateBps;
  } else {
    const parsed = parseRateToBps(rateText);
    if (parsed === null) errors.rate = 'Informe a taxa mensal ou escolha uma tabela.';
    else if (parsed === undefined) errors.rate = 'Informe a taxa em % ao mês com até 2 casas, como 1,80.';
    else if (parsed > maxMonthlyRateBps) errors.rate = `A taxa máxima da simulação é ${formatRateBps(maxMonthlyRateBps)}% ao mês.`;
    else monthlyRateBps = parsed;
  }

  const aboveMargin =
    !errors.installment && typeof marginAvailableCents === 'number' && typeof installmentCents === 'number' && installmentCents > marginAvailableCents;

  const input = { installmentCents, termMonths, monthlyRateBps };
  const valid = Object.keys(errors).length === 0 && checkPayrollLoanInput(input).length === 0;
  return {
    errors,
    aboveMargin,
    input: valid ? input : null,
    result: valid ? simulatePayrollLoan(input) : null,
    canSave: valid && !aboveMargin,
  };
};

/**
 * Caminho inverso para o campo "valor desejado": a parcela (em centavos) que libera pelo menos aquele valor,
 * ou `null` quando faltam dados ou o valor não cabe nos limites.
 */
export const installmentForDesiredAmount = ({ desiredText, termText, rateText, rateTable = null }) => {
  const releasedCents = parseBRLToCents(desiredText);
  const termMonths = parseTermMonths(termText);
  const monthlyRateBps = rateTable ? rateTable.monthlyRateBps : parseRateToBps(rateText);
  if (typeof releasedCents !== 'number' || releasedCents < 1 || typeof termMonths !== 'number' || typeof monthlyRateBps !== 'number') {
    return null;
  }
  try {
    return installmentForReleasedAmount({ releasedCents, termMonths, monthlyRateBps });
  } catch {
    return null;
  }
};

/* ------------------------------------------------------------------------------------------------
 * Textos
 * ---------------------------------------------------------------------------------------------- */

export const describeRateTable = (table) =>
  [table.name, table.bank, formatRateLabel(table.monthlyRateBps), `${table.minTermMonths}–${table.maxTermMonths} meses`].filter(Boolean).join(' · ');

/** "R$ 350,00 × 84 meses · 1,80% a.m." */
export const describeSimulationTerms = (simulation) =>
  `${formatCentsBRL(simulation.installmentCents)} × ${simulation.termMonths} ${simulation.termMonths === 1 ? 'mês' : 'meses'} · ${
    simulation.fatorcard ? formatFatorcardRate(simulation.fatorcard.monthlyRateBps) : formatRateLabel(simulation.monthlyRateBps)
  }`;

export const describeSimulationOrigin = (simulation) =>
  [
    formatDayTime(simulation.createdAt),
    simulation.createdBy?.name,
    simulation.fatorcard ? `Fatorcard · ${simulation.fatorcard.table}` : simulation.bank ?? simulation.rateTable?.name,
  ].filter(Boolean).join(' · ');

const fatorcardRateFormatter = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 8 });

export const formatFatorcardRate = (bps) => `${fatorcardRateFormatter.format(bps / 100)}% a.m.`;

export const FATORCARD_BENEFIT_DISCLAIMER = 'Estimativa de saque sujeita à conferência da margem e às condições de contratação da Fatorcard.';

/**
 * Resumo da simulação para o campo de mensagem da conversa. É um RASCUNHO: o atendente revisa e envia.
 * Deixa claro para o cliente que é uma estimativa e o que ela não inclui.
 */
export const buildSimulationMessage = (simulation) => {
  const months = simulation.termMonths === 1 ? '1 parcela' : `${simulation.termMonths} parcelas`;
  if (simulation.fatorcard) {
    return [
      'Simulação de Cartão Benefício — Saque Fatorcard',
      `• Saque líquido estimado: ${formatCentsBRL(simulation.releasedCents)}`,
      `• ${months} de ${formatCentsBRL(simulation.installmentCents)}`,
      `• Tabela ${simulation.fatorcard.table} · ${formatFatorcardRate(simulation.fatorcard.monthlyRateBps)}`,
      simulation.margin?.availability === 'BLOCKED' ? 'Margem bloqueada no portal. A contratação depende da liberação da margem.' : null,
      FATORCARD_BENEFIT_DISCLAIMER,
    ].filter(Boolean).join('\n');
  }
  const bank = typeof simulation.bank === 'string' && simulation.bank.trim() ? ` (${simulation.bank.trim()})` : '';
  return [
    'Simulação de empréstimo consignado:',
    `• Valor liberado estimado: ${formatCentsBRL(simulation.releasedCents)}`,
    `• ${months} de ${formatCentsBRL(simulation.installmentCents)}`,
    `• Taxa de juros: ${formatRateBps(simulation.monthlyRateBps)}% ao mês${bank}`,
    `• Total das parcelas: ${formatCentsBRL(simulation.totalPaidCents)}`,
    'É uma estimativa: não inclui IOF, seguro nem tarifas. O valor final é o da proposta do banco, sujeita a análise.',
  ].join('\n');
};

/** Recusas da API ao salvar (services/simulations/credit-simulations.ts) em texto para o atendente. */
export const describeSimulationError = (error) => {
  const payload = error?.payload?.error ?? null;
  const code = typeof payload?.code === 'string' ? payload.code : null;
  const details = payload?.details && typeof payload.details === 'object' ? payload.details : {};
  switch (code) {
    case 'INSTALLMENT_ABOVE_MARGIN': {
      const margin = formatCentsBRL(details.marginAvailableCents);
      return margin
        ? `A parcela passa da margem livre deste produto, que agora é ${margin}. Ajuste a parcela.`
        : 'A parcela passa da margem livre deste produto. Ajuste a parcela.';
    }
    case 'MARGIN_UNAVAILABLE':
      return 'Não há mais margem disponível para este produto neste vínculo. Atualize a página para ver a leitura atual.';
    case 'PRODUCT_NOT_SUPPORTED':
      return 'Este produto ainda não tem uma tabela de simulação.';
    case 'CONTACT_DECEASED':
      return 'Óbito informado para este contato: não é possível simular.';
    case 'VINCULO_SUPPRESSED':
      return 'Este vínculo está marcado como não contatar: não é possível simular.';
    case 'RATE_TABLE_CHANGED':
      return 'A taxa desta tabela mudou. Confira o resultado com a taxa atual e salve de novo.';
    case 'RATE_TABLE_INACTIVE':
    case 'RATE_TABLE_NOT_FOUND':
      return 'Esta tabela de taxa não está mais disponível. Escolha outra ou digite a taxa.';
    case 'TERM_OUTSIDE_RATE_TABLE':
      return typeof details.minTermMonths === 'number' && typeof details.maxTermMonths === 'number'
        ? `Esta tabela aceita de ${details.minTermMonths} a ${details.maxTermMonths} meses.`
        : 'O prazo está fora do intervalo aceito por esta tabela.';
    default:
      return null;
  }
};

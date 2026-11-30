import { MARGIN_PRODUCTS } from '@/features/margens/lib/margins.js';
import { centsToReais, parseBRLToCents } from '@/features/margens/lib/money.js';

/**
 * Dados do negócio fechado (diálogo "Ganho").
 *
 * Na tela o dinheiro é sempre centavos inteiros (`installmentCents`, `releasedCents`), com os nomes do evento
 * `deal.won` do contrato com o Margens. `toDealRequestBody` é a ÚNICA borda com PATCH /api/leads/:id/deal: se a
 * rota mudar de formato, é só ali que se mexe.
 */

export const DEAL_PRODUCT_OPTIONS = MARGIN_PRODUCTS.map(({ id, label }) => ({ value: id, label }));

const PRODUCT_CODES = new Set(MARGIN_PRODUCTS.map((product) => product.id));

export const MAX_TERM_MONTHS = 180;

const MONEY_ERROR = 'Informe o valor em reais, por exemplo 350,00.';

/**
 * Lê o formulário de ganho. Devolve `{ deal, errors }`: `deal` só com os campos preenchidos (pode ficar vazio,
 * todos são opcionais) e `errors` por campo quando algo digitado não é um valor válido.
 */
export const parseDealForm = ({ installment = '', netAmount = '', term = '', product = '', bank = '' } = {}) => {
  const errors = {};
  const deal = {};

  const installmentCents = parseBRLToCents(installment);
  if (installmentCents === undefined) errors.installment = MONEY_ERROR;
  else if (installmentCents !== null) deal.installmentCents = installmentCents;

  const releasedCents = parseBRLToCents(netAmount);
  if (releasedCents === undefined) errors.netAmount = MONEY_ERROR;
  else if (releasedCents !== null) deal.releasedCents = releasedCents;

  const termText = String(term ?? '').trim();
  if (termText) {
    const months = /^\d{1,3}$/.test(termText) ? Number.parseInt(termText, 10) : Number.NaN;
    if (!Number.isInteger(months) || months < 1 || months > MAX_TERM_MONTHS) {
      errors.term = `Informe o prazo em meses, de 1 a ${MAX_TERM_MONTHS}.`;
    } else {
      deal.termMonths = months;
    }
  }

  if (product && PRODUCT_CODES.has(product)) deal.product = product;

  const bankText = String(bank ?? '').trim();
  if (bankText) deal.bank = bankText;

  return { deal, errors };
};

export const hasDealData = (deal) => Boolean(deal && typeof deal === 'object' && Object.keys(deal).length > 0);

/**
 * Corpo de PATCH /api/leads/:id/deal como a rota aceita hoje (apps/api/src/routes/leads.ts, esquema estrito):
 * `installmentValue` e `netValue` em REAIS (número), `term` em meses, `product` e `bank` em texto. O servidor grava
 * em centavos inteiros (`Math.round(reais * 100)`), e a conversão daqui devolve exatamente os centavos digitados.
 * Só entram os campos preenchidos: campo ausente não é alterado no lead.
 *
 * @param {Record<string, unknown> | null | undefined} deal
 * @returns {Record<string, unknown>}
 */
export const toDealRequestBody = (deal) => {
  /** @type {Record<string, unknown>} */
  const body = {};
  if (!deal || typeof deal !== 'object') return body;
  const installment = centsToReais(deal.installmentCents);
  if (installment !== null) body.installmentValue = installment;
  const released = centsToReais(deal.releasedCents);
  if (released !== null) body.netValue = released;
  if (Number.isInteger(deal.termMonths)) body.term = deal.termMonths;
  if (typeof deal.product === 'string' && deal.product) body.product = deal.product;
  if (typeof deal.bank === 'string' && deal.bank) body.bank = deal.bank;
  return body;
};

/** A rota não existe neste servidor (API mais antiga que a tela) ou o lead sumiu: o resultado segue sem os dados do negócio. */
export const isDealRouteMissing = (error) => [404, 405, 501].includes(error?.status);

/**
 * Dinheiro em centavos inteiros (integração Margens e dados do negócio).
 *
 * Nada aqui faz conta de ponto flutuante sobre o valor: a formatação e a leitura do que o atendente digita
 * trabalham sobre os dígitos (texto). `12345` centavos é sempre "R$ 123,45", nunca 123.44999….
 */

/** Espaço não separável entre "R$" e o número (o mesmo que o Intl usa em pt-BR). */
const NBSP = String.fromCharCode(160);

const groupThousands = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/**
 * Centavos inteiros → "R$ 1.234,56". Devolve `null` quando o valor não é um inteiro seguro
 * (ausente, texto, fração): quem chama decide o que mostrar no lugar.
 */
export const formatCentsBRL = (cents) => {
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents)) return null;
  const negative = cents < 0;
  const digits = String(negative ? -cents : cents).padStart(3, '0');
  const reais = groupThousands(digits.slice(0, -2));
  return `${negative ? '-' : ''}R$${NBSP}${reais},${digits.slice(-2)}`;
};

const MAX_REAIS_DIGITS = 13; // 9.999.999.999.999,99 ainda cabe num inteiro seguro em centavos.

/**
 * Texto digitado em reais → centavos inteiros.
 * Aceita "1.234,56", "1234,5", "1234", "R$ 350" e também "1234.56" (ponto decimal com 1 ou 2 casas).
 * Devolve `null` para vazio e `undefined` quando o texto não é um valor em reais válido.
 */
export const parseBRLToCents = (value) => {
  const raw = String(value ?? '').replace(/R\$/gi, '').replace(/\s+/g, '');
  if (!raw) return null;
  if (!/^[\d.,]+$/.test(raw)) return undefined;

  let integerPart = raw;
  let fraction = '';
  const comma = raw.lastIndexOf(',');
  if (comma >= 0) {
    if (raw.indexOf(',') !== comma) return undefined;
    integerPart = raw.slice(0, comma);
    fraction = raw.slice(comma + 1);
    if (fraction.includes('.')) return undefined;
  } else {
    const parts = raw.split('.');
    // "1234.56": um único ponto seguido de 1 ou 2 dígitos é decimal; "1.234" e "1.234.567" são milhares.
    if (parts.length === 2 && parts[1].length >= 1 && parts[1].length <= 2) {
      [integerPart, fraction] = parts;
    }
  }

  if (fraction.length > 2) return undefined;
  if (integerPart.includes('.')) {
    const groups = integerPart.split('.');
    const validGrouping = groups[0].length >= 1 && groups[0].length <= 3 && groups.slice(1).every((group) => group.length === 3);
    if (!validGrouping) return undefined;
    integerPart = groups.join('');
  }
  if (!/^\d*$/.test(integerPart) || !/^\d*$/.test(fraction)) return undefined;
  if (!integerPart && !fraction) return undefined;

  const reaisDigits = integerPart.replace(/^0+(?=\d)/, '') || '0';
  if (reaisDigits.length > MAX_REAIS_DIGITS) return undefined;
  const cents = Number.parseInt(`${reaisDigits}${fraction.padEnd(2, '0')}`, 10);
  return Number.isSafeInteger(cents) ? cents : undefined;
};

/**
 * Centavos inteiros → número em reais (12345 → 123.45), para APIs que recebem reais.
 * Monta o decimal pelos dígitos e deixa o parser de número escolher o double mais próximo: é o mesmo valor que o
 * servidor reconstrói com `Math.round(reais * 100)`, sem divisão nem soma em ponto flutuante aqui.
 */
export const centsToReais = (cents) => {
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents)) return null;
  const negative = cents < 0;
  const digits = String(negative ? -cents : cents).padStart(3, '0');
  return Number(`${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`);
};

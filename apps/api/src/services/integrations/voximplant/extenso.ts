/**
 * Valores em reais por extenso, para a voz sintética falar "mil duzentos e trinta e quatro reais" em vez de ler
 * "R$ 1.234,56" (cada provedor de voz lê número com moeda de um jeito, e vários leem mal).
 */

const UNITS = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze',
  'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const TENS = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const HUNDREDS = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];
const SCALES: Array<[string, string]> = [['', ''], ['mil', 'mil'], ['milhão', 'milhões'], ['bilhão', 'bilhões']];
const MAX_REAIS = 1e12;

/** 1 a 999. */
function upTo999(value: number): string {
  if (value === 100) return 'cem';
  const parts: string[] = [];
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  if (hundreds) parts.push(HUNDREDS[hundreds]!);
  if (rest >= 20) {
    const units = rest % 10;
    parts.push(units ? `${TENS[Math.floor(rest / 10)]} e ${UNITS[units]}` : TENS[Math.floor(rest / 10)]!);
  } else if (rest) {
    parts.push(UNITS[rest]!);
  }
  return parts.join(' e ');
}

/** Número inteiro por extenso, até 999 bilhões. */
export function numeroPorExtenso(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0 || value >= MAX_REAIS) throw new RangeError('Valor fora do intervalo.');
  if (value === 0) return 'zero';
  const groups: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 1000)) groups.push(rest % 1000);

  const words: Array<{ text: string; group: number }> = [];
  for (let scale = groups.length - 1; scale >= 0; scale -= 1) {
    const group = groups[scale]!;
    if (!group) continue;
    const [singular, plural] = SCALES[scale]!;
    const number = scale === 1 && group === 1 ? '' : upTo999(group); // "mil", não "um mil"
    const name = scale === 0 ? '' : group === 1 ? singular : plural;
    words.push({ text: [number, name].filter(Boolean).join(' '), group });
  }
  // O último grupo leva "e" quando é menor que 100 ou centena redonda: "mil e cem", "mil e vinte", mas "mil cento e dez".
  return words.map(({ text, group }, index) => (
    index > 0 && index === words.length - 1 && (group < 100 || group % 100 === 0) ? `e ${text}` : text
  )).join(' ');
}

/** Centavos por extenso: "um real", "mil reais", "um milhão de reais", "dez reais e cinquenta centavos". */
export function reaisPorExtenso(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents >= MAX_REAIS * 100) throw new RangeError('Valor fora do intervalo.');
  const reais = Math.floor(cents / 100);
  const centavos = cents % 100;
  if (!reais && !centavos) return 'zero reais';
  const parts: string[] = [];
  if (reais) {
    // "um milhão de reais", mas "um milhão e cem reais".
    const de = reais % 1_000_000 === 0 ? 'de ' : '';
    parts.push(`${numeroPorExtenso(reais)} ${de}${reais === 1 ? 'real' : 'reais'}`);
  }
  if (centavos) parts.push(`${numeroPorExtenso(centavos)} ${centavos === 1 ? 'centavo' : 'centavos'}`);
  return parts.join(' e ');
}

const BRL = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/;
const DECIMAL = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Centavos de um texto em reais ou null se não parecer dinheiro. Aceita "R$ 1.234,56", "1.234,56" e "1234,5".
 * Só dígitos ("800", "1234.5") é ambíguo (matrícula, CPF e código também são) e só vale com `plainNumbers`, para
 * colunas cujo nome já diz que é dinheiro (o Excel entrega a célula de moeda como número).
 */
export function parseReais(text: string, { plainNumbers = false } = {}): number | null {
  let value = text.replace(/[\u00a0\s]+/g, '');
  const currency = /^R\$/i.test(value);
  if (currency) value = value.slice(2);
  const toCents = (reais: string, centavos: string | undefined) => {
    const total = Number(reais.replace(/\./g, '')) * 100 + Number((centavos ?? '').padEnd(2, '0'));
    return Number.isSafeInteger(total) && total < MAX_REAIS * 100 ? total : null;
  };
  const brl = BRL.exec(value);
  if (brl && (currency || brl[2] !== undefined)) return toCents(brl[1]!, brl[2]);
  const decimal = plainNumbers ? DECIMAL.exec(value) : null;
  return decimal ? toCents(decimal[1]!, decimal[2]) : null;
}

const MONEY_NAME = /(saque|margem|valor|limite|parcela|credito|cr[eé]dito|liberad|troco|saldo|renda|salario|beneficio)/i;

/** Nome da variável por extenso de uma variável de dinheiro: `saque` → `saque_extenso`. */
export const extensoName = (name: string) => `${name}_extenso`;

/**
 * Variáveis de planilha que são dinheiro: toda célula preenchida é um valor em reais (ao menos uma preenchida).
 * Para colunas com nome de dinheiro, número simples também conta.
 */
export function moneyVariables(names: string[], rows: Array<Record<string, string>>): string[] {
  return names.filter((name) => {
    const plainNumbers = MONEY_NAME.test(name);
    let filled = 0;
    for (const row of rows) {
      const value = row[name]?.trim();
      if (!value) continue;
      if (parseReais(value, { plainNumbers }) === null) return false;
      filled += 1;
    }
    return filled > 0;
  });
}

/**
 * Detecção de pedido de descadastro em mensagens recebidas (docs/outreach-guardrails.md, "Opt-out").
 *
 * Normaliza (minúsculas, sem acentos/pontuação, espaços colapsados) e casa quando:
 *   1. a mensagem inteira é uma palavra-chave (palavra única ou frase);
 *   2. a mensagem tem até 4 palavras e começa com uma palavra-chave de palavra única ("pare por favor");
 *   3. a mensagem contém uma frase-chave como sequência de palavras inteiras ("eu nao quero mais").
 * Assim "quero sair do aluguel" NÃO casa (não começa com a palavra-chave) e "sair" / "SAIR!" casam.
 */

export const OPT_OUT_SINGLE_WORDS = [
  'sair',
  'pare',
  'parar',
  'cancelar',
  'stop',
  'descadastrar',
  'remover',
  'bloquear',
] as const;

export const OPT_OUT_PHRASES = [
  'nao quero',
  'nao me mande',
  'nao mande mais',
  'para de mandar',
  'pare de mandar',
  'me tira da lista',
  'me tire da lista',
  'me remova',
  'nao tenho interesse',
  'nao me perturbe',
  'pare de me mandar',
  'por favor pare',
  'me tira dessa lista',
  'me tire dessa lista',
  'nao tenho mais interesse',
] as const;

/** Só casam quando são a mensagem inteira ("para" sozinho = "pare"; "para de…" já é frase). */
export const OPT_OUT_EXACT_ONLY = ['para'] as const;

const SINGLE_WORD_SET = new Set<string>(OPT_OUT_SINGLE_WORDS);

const MAX_WORDS_FOR_PREFIX_MATCH = 4;

export const normalizeOptOutText = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export type OptOutMatch = { matched: true; keyword: string; rule: 'exact' | 'prefix' | 'phrase' } | { matched: false };

export const matchOptOut = (text: string | null | undefined): OptOutMatch => {
  if (typeof text !== 'string') {
    return { matched: false };
  }
  const normalized = normalizeOptOutText(text);
  if (!normalized) {
    return { matched: false };
  }

  if (
    SINGLE_WORD_SET.has(normalized) ||
    (OPT_OUT_PHRASES as readonly string[]).includes(normalized) ||
    (OPT_OUT_EXACT_ONLY as readonly string[]).includes(normalized)
  ) {
    return { matched: true, keyword: normalized, rule: 'exact' };
  }

  const words = normalized.split(' ');
  const first = words[0] ?? '';
  if (words.length <= MAX_WORDS_FOR_PREFIX_MATCH && SINGLE_WORD_SET.has(first)) {
    return { matched: true, keyword: first, rule: 'prefix' };
  }

  const padded = ` ${normalized} `;
  const phrase = OPT_OUT_PHRASES.find((candidate) => padded.includes(` ${candidate} `));
  if (phrase) {
    return { matched: true, keyword: phrase, rule: 'phrase' };
  }

  return { matched: false };
};

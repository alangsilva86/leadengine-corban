/**
 * Leitura de listas de não contato (Não Me Perturbe, listas estaduais, planilhas da empresa).
 * Aceita CSV/TXT com um telefone por linha ou com coluna de telefone (cabeçalho "telefone", "celular",
 * "phone", "número"…). Devolve telefones em E.164 brasileiro (+55…), sem repetição.
 */

const HEADER_PATTERN = /telefone|celular|phone|n[uú]mero|fone|whats|msisdn|contato/i;
const SPLIT_PATTERN = /[;,\t|]/;

/** "+5511987654321" para números brasileiros com DDD; `null` se não parecer telefone. */
export const normalizeBrazilianPhone = (value) => {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('0') && (digits.length === 11 || digits.length === 12)) digits = digits.slice(1);
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  if (!digits.startsWith('55') || (digits.length !== 12 && digits.length !== 13)) return null;
  const ddd = Number(digits.slice(2, 4));
  if (ddd < 11 || ddd > 99) return null;
  return `+${digits}`;
};

const splitRow = (line) => line.split(SPLIT_PATTERN).map((cell) => cell.replace(/^"|"$/g, '').trim());

/**
 * @returns {{ phones: string[], invalidRows: number, duplicateRows: number }}
 */
export const parseSuppressionFile = (text) => {
  const lines = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return { phones: [], invalidRows: 0, duplicateRows: 0 };

  let column = null;
  const header = splitRow(lines[0]);
  const headerIndex = header.findIndex((cell) => HEADER_PATTERN.test(cell) && !/\d{6,}/.test(cell));
  const rows = headerIndex >= 0 ? lines.slice(1) : lines;
  if (headerIndex >= 0) column = headerIndex;

  const seen = new Set();
  let invalidRows = 0;
  let duplicateRows = 0;
  for (const line of rows) {
    const cells = splitRow(line);
    const candidates = column !== null ? [cells[column]] : cells;
    const phone = candidates.map(normalizeBrazilianPhone).find(Boolean) ?? null;
    if (!phone) {
      invalidRows += 1;
    } else if (seen.has(phone)) {
      duplicateRows += 1;
    } else {
      seen.add(phone);
    }
  }
  return { phones: [...seen], invalidRows, duplicateRows };
};

/** Lê um arquivo como texto (FileReader funciona em todos os navegadores e no jsdom). */
export const readFileAsText = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Não foi possível ler o arquivo.'));
    reader.readAsText(file);
  });

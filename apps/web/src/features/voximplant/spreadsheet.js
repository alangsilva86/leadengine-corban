/** Leitura de planilhas de contatos no navegador (CSV e XLSX) e helpers de variáveis do roteiro. */

export const MAX_ROWS = 20_000;

const PHONE_HEADERS = /^(telefone|phone|celular|cel|fone|whatsapp|numero|n[uú]mero|tel|mobile)\d*$/;

/** Nome de variável a partir do cabeçalho: minúsculas, sem acento, só letras/números/_ . */
export function slugify(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

function detectDelimiter(firstLine) {
  const count = (char) => firstLine.split(char).length - 1;
  const candidates = [';', ',', '\t'].map((char) => [char, count(char)]);
  candidates.sort((a, b) => b[1] - a[1]);
  return candidates[0][1] > 0 ? candidates[0][0] : ',';
}

/** CSV com aspas, quebra de linha dentro de aspas e BOM; delimitador ; , ou tab detectado na primeira linha. */
export function parseCsv(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = detectDelimiter(firstLine);
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"' && cell === '') {
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => String(value).trim() !== ''));
}

/** Matriz (primeira linha = cabeçalhos) → { headers, rows: objetos com texto }. */
export function tableFromMatrix(matrix) {
  if (!matrix.length) return { headers: [], rows: [], truncated: false };
  const used = new Map();
  const headers = matrix[0].map((raw, index) => {
    const base = String(raw ?? '').trim() || `Coluna ${index + 1}`;
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);
    return seen ? `${base} (${seen + 1})` : base;
  });
  const body = matrix.slice(1);
  const rows = body.slice(0, MAX_ROWS).map((cells) => Object.fromEntries(
    headers.map((header, index) => [header, cellText(cells[index])]),
  ));
  return { headers, rows, truncated: body.length > MAX_ROWS };
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value);
  return String(value).trim();
}

async function readText(file) {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

/** Lê CSV ou XLSX. Lança Error com mensagem amigável para formatos não suportados. */
export async function readSpreadsheet(file) {
  const name = String(file?.name ?? '').toLowerCase();
  if (name.endsWith('.xlsx')) {
    const { readSheet } = await import('read-excel-file/browser');
    return tableFromMatrix(await readSheet(file));
  }
  if (name.endsWith('.csv') || name.endsWith('.txt') || file?.type === 'text/csv') {
    return tableFromMatrix(parseCsv(await readText(file)));
  }
  if (name.endsWith('.xls')) {
    throw new Error('Arquivos .xls antigos não são lidos. No Excel, use "Salvar como" → Pasta de Trabalho (.xlsx) ou CSV.');
  }
  throw new Error('Envie uma planilha .xlsx ou .csv.');
}

export const phoneDigits = (value) => String(value ?? '').replace(/\D/g, '');
const looksLikePhone = (value) => {
  const digits = phoneDigits(value);
  return digits.length >= 10 && digits.length <= 13;
};

/** Coluna de telefone: primeiro pelo nome do cabeçalho, depois pela coluna com mais valores com cara de telefone. */
export function detectPhoneColumn(headers, rows) {
  const byName = headers.find((header) => PHONE_HEADERS.test(slugify(header).replace(/_/g, '')));
  if (byName) return byName;
  const sample = rows.slice(0, 50);
  let best = null;
  let bestScore = 0;
  for (const header of headers) {
    const score = sample.filter((row) => looksLikePhone(row[header])).length;
    if (score > bestScore) {
      best = header;
      bestScore = score;
    }
  }
  return sample.length && bestScore >= Math.ceil(sample.length / 2) ? best : null;
}

/** Variáveis {{assim}} usadas em textos (ignora as de sistema em MAIÚSCULAS, como {{CURRENT_DATE 0}}). */
export function variablesInText(text) {
  const names = new Set();
  for (const match of String(text ?? '').matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
    const name = match[1];
    if (/^[a-z_][a-z0-9_]*$/i.test(name) && name !== name.toUpperCase()) names.add(name);
  }
  return [...names];
}

export const SAMPLE_VALUES = {
  first_name: 'Maria',
  nome: 'Maria da Silva',
  saque: 'R$ 3.317,30',
  saque_extenso: 'três mil trezentos e dezessete reais e trinta centavos',
  margem: 'R$ 812,40',
  margem_extenso: 'oitocentos e doze reais e quarenta centavos',
  convenio: 'Paraipaba',
  matricula: '123456',
  phone: '5585999990000',
};

/** Pré-visualização: troca {{variável}} pelo exemplo (ou deixa o nome entre colchetes quando não há exemplo). */
export function renderPreview(text, values = SAMPLE_VALUES) {
  return String(text ?? '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, name) => {
    if (Object.hasOwn(values, name)) return values[name];
    return name === name.toUpperCase() ? whole : `[${name}]`;
  });
}

export const maskPhone = (value) => {
  const digits = phoneDigits(value);
  return digits.length > 4 ? `•••• ${digits.slice(-4)}` : value;
};

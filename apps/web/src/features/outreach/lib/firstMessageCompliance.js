/**
 * Checagem ao vivo da primeira mensagem (mesmas regras que a API aplica no envio):
 * identificação da empresa, instrução "SAIR", nada de links e nenhum campo do modelo por preencher.
 */

const normalize = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

// Mesma expressão da API (apps/api/src/services/outreach/content.ts): protocolo, "www." ou domínio com
// extensão comum (bit.ly/x, empresa.com.br) seguido de fim, espaço ou pontuação.
const URL_PATTERN =
  /(\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|br|io|app|me|ly|co|info|biz|site|online|xyz|link|gl|tv|store|shop|page|dev)(?=$|[\s/?#:)\],.!;]))/i;

// Campos do modelo. A API devolve os que ficaram sem valor como "[motivo]"; o editor usa "{{motivo}}".
const TEMPLATE_KEYS = 'nome|agente|empresa|cnpj|banco|motivo|origem';
const PLACEHOLDER_PATTERN = new RegExp(`\\{\\{\\s*[\\p{L}\\w]+\\s*\\}\\}|\\[(?:${TEMPLATE_KEYS})\\]`, 'iu');
const FILLABLE_PATTERN = new RegExp(`\\{\\{\\s*([\\p{L}\\w]+)\\s*\\}\\}|\\[(${TEMPLATE_KEYS})\\]`, 'giu');

export const hasUrl = (text) => URL_PATTERN.test(String(text ?? ''));

// Como a API: texto sem acentos e em minúsculas, "sair" como palavra inteira ("SAIR!" vale, "sairá" não).
export const hasOptOutInstruction = (text) => /(^|[^a-z0-9])sair([^a-z0-9]|$)/.test(normalize(text));

export const hasPendingPlaceholder = (text) => PLACEHOLDER_PATTERN.test(String(text ?? ''));

/**
 * @returns {{ items: Array<{ id: string, label: string, ok: boolean | null, hint: string }>, passed: boolean }}
 * `ok: null` = não dá para conferir aqui (a API confere no envio); não bloqueia.
 */
export const checkFirstMessage = (text, { companyName } = {}) => {
  const message = String(text ?? '');
  const hasText = message.trim().length > 0;
  const company = normalize(companyName);

  let identification;
  if (!company) {
    identification = {
      ok: null,
      hint: 'Mencione o nome da empresa. A conferência final é feita no envio.',
    };
  } else {
    const ok = hasText && normalize(message).includes(company);
    identification = {
      ok,
      hint: ok ? `Menciona “${companyName.trim()}”.` : `Inclua o nome da empresa: “${companyName.trim()}”.`,
    };
  }

  const optOut = hasText && hasOptOutInstruction(message);
  const noLinks = !hasUrl(message);
  const filled = hasText && !hasPendingPlaceholder(message);

  const items = [
    { id: 'identity', label: 'Identificação da empresa', ...identification },
    {
      id: 'opt-out',
      label: 'Como parar de receber (SAIR)',
      ok: optOut,
      hint: optOut ? 'Explica como sair.' : 'Inclua: “Se não quiser receber nossas mensagens, responda SAIR.”',
    },
    {
      id: 'no-links',
      label: 'Sem links',
      ok: noLinks,
      hint: noLinks ? 'Nenhum link na mensagem.' : 'Tire os links: no primeiro contato eles aumentam o risco de denúncia.',
    },
    {
      id: 'filled',
      label: 'Modelo preenchido',
      ok: filled,
      hint: filled ? 'Sem campos em branco.' : hasText ? 'Complete os campos em aberto, como [motivo] ou {{motivo}}.' : 'Escreva a mensagem.',
    },
  ];

  return { items, passed: items.every((item) => item.ok !== false) };
};

/** Preenche campos que a prévia deixou em aberto ({{motivo}}, {{origem}}) com o que o atendente informou. */
export const fillPendingPlaceholders = (text, values = {}) =>
  String(text ?? '').replace(FILLABLE_PATTERN, (match, curlyKey, bracketKey) => {
    const value = values[String(curlyKey ?? bracketKey).toLowerCase()];
    return typeof value === 'string' && value.trim() ? value.trim() : match;
  });

/**
 * Renderiza o modelo como a API faz (services/outreach/content.ts): `{{nome}}` vira " Fulano" ou "",
 * campos sem valor ficam visíveis como "[motivo]". Usado quando o contato ainda não existe e a prévia
 * da API (que exige contactId) não está disponível.
 */
export const renderFirstMessageTemplate = (template, variables = {}) =>
  String(template ?? '').replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (_match, rawKey) => {
    const key = rawKey.toLowerCase();
    const value = typeof variables[key] === 'string' ? variables[key].trim() : '';
    if (key === 'nome') return value ? ` ${value}` : '';
    return value || `[${key}]`;
  });

/**
 * Checagem 12: conteúdo do primeiro contato (Res. CMN 4.935/2021 — identificação do correspondente; LGPD art. 18 e
 * WhatsApp Business Messaging Policy — opt-out fácil; sem links/anexos, o padrão mais denunciado como spam).
 */

export type FirstMessageRequirement = 'COMPANY_NAME' | 'SAIR_INSTRUCTION' | 'NO_URL' | 'NO_MEDIA';

export type OutboundContentSummary = {
  text: string;
  /** Mídia, anexo, localização, contato, enquete, template… qualquer coisa além de texto puro. */
  hasMedia: boolean;
};

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const URL_PATTERN =
  /(\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|br|io|app|me|ly|co|info|biz|site|online|xyz|link|gl|tv|store|shop|page|dev)(?=$|[\s/?#:)\],.!;]))/i;

export const containsUrl = (text: string): boolean => URL_PATTERN.test(text);

export const checkFirstMessageContent = ({
  content,
  companyName,
}: {
  content: OutboundContentSummary;
  companyName: string | null;
}): { compliant: boolean; missing: FirstMessageRequirement[] } => {
  const missing: FirstMessageRequirement[] = [];
  const text = normalize(content.text ?? '');
  const company = companyName ? normalize(companyName) : '';

  if (!company || !text.includes(company)) {
    missing.push('COMPANY_NAME');
  }
  if (!/(^|[^a-z0-9])sair([^a-z0-9]|$)/.test(text)) {
    missing.push('SAIR_INSTRUCTION');
  }
  if (containsUrl(content.text ?? '')) {
    missing.push('NO_URL');
  }
  if (content.hasMedia) {
    missing.push('NO_MEDIA');
  }
  return { compliant: missing.length === 0, missing };
};

export type FirstMessageVariables = {
  nome?: string | null;
  agente?: string | null;
  empresa?: string | null;
  cnpj?: string | null;
  banco?: string | null;
  motivo?: string | null;
  origem?: string | null;
};

/**
 * Preenche o modelo. `{{nome}}` vira " Fulano" (com espaço) ou "" — o modelo padrão é "Olá{{nome}}, …".
 * Variáveis sem valor ficam visíveis como `[motivo]` para o operador completar antes de enviar.
 */
export const renderFirstMessageTemplate = (
  template: string,
  variables: FirstMessageVariables
): { text: string; unresolved: string[] } => {
  const unresolved = new Set<string>();
  const text = template.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (_match, rawKey: string) => {
    const key = rawKey.toLowerCase() as keyof FirstMessageVariables;
    const value = variables[key];
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (key === 'nome') {
      return trimmed ? ` ${trimmed}` : '';
    }
    if (!trimmed) {
      unresolved.add(key);
      return `[${key}]`;
    }
    return trimmed;
  });
  return { text, unresolved: [...unresolved] };
};

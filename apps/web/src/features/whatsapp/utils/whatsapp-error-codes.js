import { OUTREACH_ERROR_COPY, resolveOutreachErrorCopy } from '@/lib/outreach-errors.js';

// Bloqueios da Proteção do WhatsApp (consentimento, horário, limites): não são falhas de conexão
// nem podem ser repetidos automaticamente. O texto vive em lib/outreach-errors.js.
const OUTREACH_ERRORS = Object.fromEntries(
  Object.entries(OUTREACH_ERROR_COPY).map(([code, copy]) => [code, { code, ...copy }]),
);

const NORMALIZED_WHATSAPP_ERRORS = {
  INSTANCE_NOT_CONNECTED: {
    code: 'INSTANCE_NOT_CONNECTED',
    title: 'Número desconectado',
    description: 'Reconecte o número de WhatsApp para voltar a enviar mensagens.',
  },
  INVALID_TO: {
    code: 'INVALID_TO',
    title: 'Número de destino inválido',
    description: 'Revise o número informado e confirme se o contato possui WhatsApp ativo.',
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    title: 'Limite de envio atingido',
    description: 'O WhatsApp limitou os envios deste número. Aguarde alguns minutos antes de tentar de novo.',
  },
  BROKER_TIMEOUT: {
    code: 'BROKER_TIMEOUT',
    title: 'Tempo limite excedido',
    description: 'O WhatsApp demorou a responder. Tente de novo em alguns segundos.',
  },
  BROKER_NOT_CONFIGURED: {
    code: 'BROKER_NOT_CONFIGURED',
    title: 'WhatsApp não configurado',
    description: 'Conecte um número de WhatsApp para enviar mensagens.',
  },
  // Erros de mídia (API ou broker, `details.source: 'broker'`). Nenhum é repetido automaticamente (useSendMessage).
  // 400, `details.reason`: INVALID_URL, PROTOCOL_NOT_ALLOWED, CREDENTIALS_NOT_ALLOWED, PRIVATE_ADDRESS, HOST_NOT_ALLOWED.
  MEDIA_URL_NOT_ALLOWED: {
    code: 'MEDIA_URL_NOT_ALLOWED',
    title: 'Anexo não aceito',
    description: 'Só dá para enviar arquivos anexados pelo Lead Engine, não links de outros sites. Anexe o arquivo de novo e envie.',
  },
  // 413: maior do que o WhatsApp aceita.
  MEDIA_TOO_LARGE: {
    code: 'MEDIA_TOO_LARGE',
    title: 'Arquivo grande demais',
    description: 'O WhatsApp não aceita um arquivo desse tamanho. Reduza o arquivo (ou envie em partes) e anexe de novo.',
  },
  // 424, `details.reason`: DNS_LOOKUP_FAILED, NETWORK_ERROR, HTTP_STATUS, TOO_MANY_REDIRECTS, EMPTY_BODY, TIMEOUT.
  MEDIA_FETCH_FAILED: {
    code: 'MEDIA_FETCH_FAILED',
    title: 'Não conseguimos baixar o anexo',
    description: 'O arquivo não pôde ser baixado para envio. Anexe o arquivo de novo e envie.',
  },
  ...OUTREACH_ERRORS,
};

export const normalizeWhatsAppErrorCode = (code) => {
  if (typeof code !== 'string') {
    return null;
  }
  const normalized = code.trim().toUpperCase();
  return normalized.length > 0 ? normalized : null;
};

/**
 * Texto amigável para um código de erro de envio.
 * `details` (opcional) vem de `error.payload.error.details`; nos bloqueios de política vira a linha `detail`
 * ("Próxima janela: seg 09:00", "Disponível de novo em 1 min 20 s"…).
 * @param {unknown} code
 * @param {string | null} [fallbackMessage]
 * @param {Record<string, unknown> | null} [details]
 * @param {{ now?: number | Date }} [options]
 */
export const resolveWhatsAppErrorCopy = (code, fallbackMessage, details = null, options = {}) => {
  const normalized = normalizeWhatsAppErrorCode(code);
  const outreach = normalized ? resolveOutreachErrorCopy(normalized, details, options) : null;
  if (outreach) {
    return outreach;
  }
  if (!normalized) {
    return {
      code: null,
      title: null,
      description: fallbackMessage ?? null,
    };
  }

  const copy = NORMALIZED_WHATSAPP_ERRORS[normalized];
  if (!copy) {
    return {
      code: normalized,
      title: null,
      description: fallbackMessage ?? null,
    };
  }

  return {
    code: copy.code,
    title: copy.title,
    description: copy.description,
  };
};

export const isNormalizedWhatsAppError = (code) => {
  const normalized = normalizeWhatsAppErrorCode(code);
  return Boolean(normalized && NORMALIZED_WHATSAPP_ERRORS[normalized]);
};

export const getAllWhatsAppErrorCodes = () => Object.keys(NORMALIZED_WHATSAPP_ERRORS);

export default NORMALIZED_WHATSAPP_ERRORS;

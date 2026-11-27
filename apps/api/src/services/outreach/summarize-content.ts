import type { OutboundContentSummary } from './content';

const NON_TEXT_METADATA_KEYS = ['attachments', 'location', 'contacts', 'contact', 'poll', 'template', 'media'] as const;

/**
 * Resume o que vai ser enviado para a checagem de conteúdo: texto + "tem algo além de texto puro?".
 * Aceita o SendMessageDTO (type em maiúsculas) e o NormalizedMessagePayload (type em minúsculas).
 */
export const summarizeOutboundContent = (input: {
  type?: string | null;
  content?: string | null;
  caption?: string | null;
  mediaUrl?: string | null;
  metadata?: Record<string, unknown> | null;
}): OutboundContentSummary => {
  const type = (input.type ?? 'TEXT').toString().toUpperCase();
  const metadata = input.metadata ?? {};
  const hasNonTextMetadata = NON_TEXT_METADATA_KEYS.some((key) => {
    const value = metadata[key];
    if (value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.length > 0;
    return true;
  });
  const hasMediaUrl = typeof input.mediaUrl === 'string' && input.mediaUrl.trim().length > 0;
  return {
    text: [input.content, input.caption].filter((part): part is string => typeof part === 'string').join('\n'),
    hasMedia: type !== 'TEXT' || hasMediaUrl || hasNonTextMetadata,
  };
};

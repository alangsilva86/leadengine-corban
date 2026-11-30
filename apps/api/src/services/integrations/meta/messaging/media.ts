import { saveWhatsAppMedia } from '../../../whatsapp-media-service';

/**
 * Mídia recebida pelo Messenger/Instagram. As URLs da Meta expiram, então baixamos e guardamos no storage próprio.
 *
 * SSRF: o worker só segue URLs `https:` (porta padrão, sem usuário/senha) cujo host é da CDN da Meta — inclusive em
 * cada redirecionamento, que seguimos à mão. Tamanho máximo 25 MB (cabeçalho e contagem real), timeout de 20 s.
 */

export const META_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 20_000;

const EXACT_HOSTS = new Set(['lookaside.fbsbx.com', 'lookaside.facebook.com']);
const SUFFIX_HOSTS = ['.fbcdn.net', '.cdninstagram.com'];

export class MetaMediaDownloadError extends Error {
  constructor(public readonly reason: 'URL_NOT_ALLOWED' | 'TOO_LARGE' | 'HTTP_ERROR' | 'NETWORK' | 'EMPTY') {
    super(`Falha ao baixar mídia da Meta: ${reason}`);
    this.name = 'MetaMediaDownloadError';
  }
}

export const isAllowedMetaMediaUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  return EXACT_HOSTS.has(host) || SUFFIX_HOSTS.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const readCapped = async (response: Response, controller: AbortController): Promise<Buffer> => {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > META_MEDIA_MAX_BYTES) {
    controller.abort();
    throw new MetaMediaDownloadError('TOO_LARGE');
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > META_MEDIA_MAX_BYTES) throw new MetaMediaDownloadError('TOO_LARGE');
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > META_MEDIA_MAX_BYTES) {
      controller.abort();
      throw new MetaMediaDownloadError('TOO_LARGE');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
};

export const downloadMetaMedia = async (
  rawUrl: string,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike
): Promise<{ buffer: Buffer; mimeType: string | null }> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isAllowedMetaMediaUrl(current)) throw new MetaMediaDownloadError('URL_NOT_ALLOWED');
      let response: Response;
      try {
        response = await fetchImpl(current, { redirect: 'manual', signal: controller.signal });
      } catch (error) {
        if (error instanceof MetaMediaDownloadError) throw error;
        throw new MetaMediaDownloadError('NETWORK');
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw new MetaMediaDownloadError('HTTP_ERROR');
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) throw new MetaMediaDownloadError('HTTP_ERROR');
      const buffer = await readCapped(response, controller);
      if (buffer.length === 0) throw new MetaMediaDownloadError('EMPTY');
      const contentType = response.headers.get('content-type');
      return { buffer, mimeType: contentType ? contentType.split(';')[0]!.trim() || null : null };
    }
    throw new MetaMediaDownloadError('HTTP_ERROR');
  } catch (error) {
    if (error instanceof MetaMediaDownloadError) throw error;
    throw new MetaMediaDownloadError('NETWORK');
  } finally {
    clearTimeout(timer);
  }
};

export type StoredMetaMedia =
  | { ok: true; mediaUrl: string; expiresInSeconds: number; mimeType: string | null; size: number }
  | { ok: false; reason: string };

/** Baixa e guarda. Nunca lança: falha vira `{ ok: false }` e a mensagem fica com `metadata.media.unavailable`. */
export const storeMetaMedia = async ({
  url,
  tenantId,
  assetExternalId,
  scopedId,
  messageId,
  fileName,
  fetchImpl,
}: {
  url: string;
  tenantId: string;
  assetExternalId: string;
  scopedId: string;
  messageId: string;
  fileName?: string | null;
  fetchImpl?: FetchLike;
}): Promise<StoredMetaMedia> => {
  try {
    const { buffer, mimeType } = await downloadMetaMedia(url, fetchImpl);
    const descriptor = await saveWhatsAppMedia({
      buffer,
      tenantId,
      instanceId: `meta-${assetExternalId}`,
      chatId: scopedId,
      messageId,
      ...(fileName ? { originalName: fileName } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
    return { ok: true, mediaUrl: descriptor.mediaUrl, expiresInSeconds: descriptor.expiresInSeconds, mimeType, size: buffer.length };
  } catch (error) {
    return { ok: false, reason: error instanceof MetaMediaDownloadError ? error.reason : 'STORAGE_ERROR' };
  }
};

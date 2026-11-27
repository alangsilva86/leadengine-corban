import { downloadContentFromMessage, type MediaType } from 'baileys';

/** Tipos enviados pela API (`IMAGE`, `VIDEO`, …) → tipo de mídia do Baileys (define as chaves HKDF). */
const MEDIA_TYPE_MAP: Record<string, MediaType> = {
  IMAGE: 'image',
  VIDEO: 'video',
  AUDIO: 'audio',
  PTT: 'audio',
  VOICE: 'audio',
  DOCUMENT: 'document',
  STICKER: 'sticker',
  GIF: 'video',
  PTV: 'video',
};

export const resolveMediaType = (value: string | null | undefined): MediaType | null => {
  if (!value) return null;
  return MEDIA_TYPE_MAP[value.trim().toUpperCase()] ?? null;
};

/** Aceita base64 padrão ou base64url, com ou sem padding. */
export const decodeMediaKey = (value: string): Buffer | null => {
  const normalized = value.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return null;
  }
  const buffer = Buffer.from(normalized, 'base64');
  // A media key do WhatsApp tem 32 bytes.
  return buffer.length === 32 ? buffer : null;
};

/** Detecta o MIME pelos primeiros bytes; a API usa o Content-Type da resposta quando ele é informado. */
export const sniffMimeType = (buffer: Buffer): string | null => {
  const startsWith = (bytes: number[], offset = 0) => bytes.every((byte, index) => buffer[offset + index] === byte);
  const ascii = (start: number, end: number) => buffer.subarray(start, end).toString('latin1');

  if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith([0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === '%PDF') return 'application/pdf';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(0, 3) === 'ID3' || startsWith([0xff, 0xfb]) || startsWith([0xff, 0xf3])) return 'audio/mpeg';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    return brand.startsWith('M4A') ? 'audio/mp4' : 'video/mp4';
  }
  return null;
};

export class MediaRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaRequestError';
  }
}

export class MediaTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Mídia maior que o limite de ${limitBytes} bytes`);
    this.name = 'MediaTooLargeError';
  }
}

export class MediaTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Download da mídia sem conclusão em ${timeoutMs} ms`);
    this.name = 'MediaTimeoutError';
  }
}

/** Host do CDN usado pelo Baileys para `directPath` (DEF_MEDIA_HOST). */
export const DEFAULT_MEDIA_HOST = 'mmg.whatsapp.net';

const isWhatsAppMediaHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === 'whatsapp.net' || host.endsWith('.whatsapp.net');
};

/**
 * Onde o Baileys vai buscar a mídia. Sem esta validação o broker faria GET em qualquer endereço (SSRF):
 * o rc14 baixa direto de `url` quando não há `directPath`, e monta `https://mmg.whatsapp.net${directPath}` por
 * concatenação — um `directPath` como `@interno:8080/x` viraria `https://mmg.whatsapp.net@interno:8080/x`.
 * Aceita só URL https do CDN do WhatsApp (`*.whatsapp.net`, porta padrão, sem usuário/senha) ou um caminho, que
 * ganha a `/` inicial quando falta (como a API faz) e precisa resolver para o host padrão.
 */
export const resolveMediaSource = (raw: string): { url: string } | { directPath: string } => {
  const value = raw.trim();
  // Sem espaço, caractere de controle nem `\` (o parser de URL trata `\` como `/`).
  const hasUnsafeChar = [...value].some((char) => char <= ' ' || char === '\u007f' || char === '\\');
  if (!value || hasUnsafeChar) {
    throw new MediaRequestError('directPath inválido');
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new MediaRequestError('directPath inválido');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !isWhatsAppMediaHost(url.hostname)) {
      throw new MediaRequestError('URL de mídia fora do CDN do WhatsApp (só https://*.whatsapp.net)');
    }
    return { url: url.toString() };
  }

  const directPath = value.startsWith('/') ? value : `/${value}`;
  let resolved: URL;
  try {
    resolved = new URL(`https://${DEFAULT_MEDIA_HOST}${directPath}`);
  } catch {
    throw new MediaRequestError('directPath inválido');
  }
  if (resolved.host !== DEFAULT_MEDIA_HOST) {
    throw new MediaRequestError('directPath inválido');
  }
  return { directPath };
};

export type MediaDownloadInput = {
  directPath?: unknown;
  mediaKey?: unknown;
  mediaType?: unknown;
};

export type MediaDownloadResult = { buffer: Buffer; mimeType: string | null };

export type Downloader = typeof downloadContentFromMessage;

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
/** O Baileys não passa timeout ao fetch do CDN: sem este teto, um CDN parado prenderia a requisição para sempre. */
const MEDIA_TIMEOUT_MS = 60_000;

/**
 * Baixa e decifra uma mídia recebida a partir de `directPath` + `mediaKey` (não precisa de socket conectado).
 * Lança MediaRequestError para entrada inválida (400), MediaTooLargeError (413), MediaTimeoutError (504) e
 * propaga falhas do download (502).
 */
export const downloadMedia = async (
  input: MediaDownloadInput,
  options: { downloader?: Downloader; maxBytes?: number; timeoutMs?: number } = {},
): Promise<MediaDownloadResult> => {
  const directPath = typeof input.directPath === 'string' ? input.directPath.trim() : '';
  const mediaKeyRaw = typeof input.mediaKey === 'string' ? input.mediaKey : '';
  if (!directPath || !mediaKeyRaw) {
    throw new MediaRequestError('directPath e mediaKey (base64) são obrigatórios');
  }

  const mediaKey = decodeMediaKey(mediaKeyRaw);
  if (!mediaKey) {
    throw new MediaRequestError('mediaKey inválida: esperado base64 de 32 bytes');
  }

  const mediaType = resolveMediaType(typeof input.mediaType === 'string' ? input.mediaType : null);
  if (!mediaType) {
    throw new MediaRequestError('mediaType inválido: use IMAGE, VIDEO, AUDIO, DOCUMENT ou STICKER');
  }

  const source = resolveMediaSource(directPath);
  const downloader = options.downloader ?? downloadContentFromMessage;
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
  const timeoutMs = options.timeoutMs ?? MEDIA_TIMEOUT_MS;

  type MediaStream = Awaited<ReturnType<Downloader>>;
  let stream: MediaStream | null = null;
  let timedOut = false;
  let rejectTimeout: (error: Error) => void = () => undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  timeout.catch(() => undefined);
  const timer = setTimeout(() => {
    timedOut = true;
    const error = new MediaTimeoutError(timeoutMs);
    stream?.destroy(error);
    rejectTimeout(error);
  }, timeoutMs);
  timer.unref?.();

  try {
    const pending = downloader({ mediaKey, ...source }, mediaType);
    // Resposta que chega depois do timeout: fecha o stream para não vazar a conexão.
    void pending.then((late) => (timedOut ? late.destroy() : undefined)).catch(() => undefined);
    stream = await Promise.race([pending, timeout]);

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buffer.length;
      if (total > maxBytes) {
        stream.destroy();
        throw new MediaTooLargeError(maxBytes);
      }
      chunks.push(buffer);
    }
    if (timedOut) throw new MediaTimeoutError(timeoutMs);

    const buffer = Buffer.concat(chunks);
    return { buffer, mimeType: sniffMimeType(buffer) };
  } finally {
    clearTimeout(timer);
  }
};

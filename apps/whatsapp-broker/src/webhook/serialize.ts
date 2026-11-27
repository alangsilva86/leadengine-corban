import { isGroupJid, isIgnoredChat } from '../messages/jid.js';

// Tipos recursivos: `Record<string, JsonValue>` aqui seria uma referência circular de alias (TS2456).
// eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonRecord = Record<string, JsonValue>;

const MAX_DEPTH = 64;

const isLongLike = (value: object): value is { low: number; high: number; unsigned?: boolean } => {
  const record = value as Record<string, unknown>;
  if (record.__isLong__ === true) return true;
  if (typeof record.low !== 'number' || typeof record.high !== 'number') return false;
  return Object.keys(record).every((key) => key === 'low' || key === 'high' || key === 'unsigned');
};

const longToNumber = ({ low, high, unsigned }: { low: number; high: number; unsigned?: boolean }): number => {
  const highPart = unsigned ? high >>> 0 : high;
  return highPart * 2 ** 32 + (low >>> 0);
};

/** Formato do BufferJSON.replacer do Baileys: `{ type: 'Buffer', data: <base64 | number[]> }`. */
const bufferJsonToBase64 = (value: object): string | null => {
  const record = value as Record<string, unknown>;
  if (record.type !== 'Buffer' || !('data' in record)) return null;
  const keys = Object.keys(record);
  if (keys.length !== 2) return null;
  if (typeof record.data === 'string') return record.data;
  if (Array.isArray(record.data) && record.data.every((byte) => typeof byte === 'number')) {
    return Buffer.from(record.data as number[]).toString('base64');
  }
  return null;
};

/**
 * Converte qualquer valor vindo do Baileys (instâncias protobuf, Buffer, Uint8Array, Long) em JSON puro:
 * bytes → base64, Long/bigint → number, Date → ISO. Não usa o `toJSON` do protobufjs (que transformaria
 * Long em string e enums em nomes). Campos `undefined` e funções são descartados.
 */
export const toJsonSafe = (value: unknown, seen: WeakSet<object> = new WeakSet(), depth = 0): JsonValue | undefined => {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'bigint':
      return Number(value);
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }

  const object = value as object;
  if (Buffer.isBuffer(object)) return object.toString('base64');
  if (object instanceof Uint8Array) return Buffer.from(object.buffer, object.byteOffset, object.byteLength).toString('base64');
  if (object instanceof ArrayBuffer) return Buffer.from(object).toString('base64');
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? null : object.toISOString();
  if (isLongLike(object)) return longToNumber(object);

  const bufferJson = bufferJsonToBase64(object);
  if (bufferJson !== null) return bufferJson;

  if (depth >= MAX_DEPTH || seen.has(object)) return null;
  seen.add(object);

  try {
    if (Array.isArray(object)) {
      return object.map((entry) => toJsonSafe(entry, seen, depth + 1) ?? null);
    }

    const result: JsonRecord = {};
    for (const key of Object.keys(object)) {
      const converted = toJsonSafe((object as Record<string, unknown>)[key], seen, depth + 1);
      if (converted !== undefined) {
        result[key] = converted;
      }
    }
    return result;
  } finally {
    seen.delete(object);
  }
};

const asJsonRecord = (value: JsonValue | undefined): JsonRecord | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : null;

/** Invólucros que a API já desembrulha sozinha (baileys-raw-normalizer.ts); mantidos como vieram. */
const API_UNWRAPPED_CONTAINERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];

/**
 * Documento com legenda chega como `documentWithCaptionMessage.message.documentMessage`, que a API não
 * desembrulha (viraria tipo `unknown`). Sobe o conteúdo interno para o nível do invólucro, inclusive
 * dentro de ephemeral/viewOnce, preservando os demais campos (ex.: messageContextInfo).
 */
export const unwrapDocumentWithCaption = (content: JsonRecord): JsonRecord => {
  let result = content;
  const inner = asJsonRecord(asJsonRecord(content.documentWithCaptionMessage)?.message);
  if (inner) {
    const { documentWithCaptionMessage: _container, ...rest } = content;
    result = { ...rest, ...inner };
  }
  for (const wrapperKey of API_UNWRAPPED_CONTAINERS) {
    const wrapper = asJsonRecord(result[wrapperKey]);
    const nested = asJsonRecord(wrapper?.message);
    if (wrapper && nested) {
      result = { ...result, [wrapperKey]: { ...wrapper, message: unwrapDocumentWithCaption(nested) } };
    }
  }
  return result;
};

export const serializeMessage = (message: unknown): JsonRecord => {
  const converted = toJsonSafe(message);
  const record = converted && typeof converted === 'object' && !Array.isArray(converted) ? converted : {};
  const content = asJsonRecord(record.message);
  return content ? { ...record, message: unwrapDocumentWithCaption(content) } : record;
};

/** Chaves de conteúdo que não contam como "mensagem de verdade" ao lado de um protocolMessage. */
const AUXILIARY_CONTENT_KEYS = new Set(['messageContextInfo', 'senderKeyDistributionMessage']);

export const isProtocolOnlyMessage = (content: object | null | undefined): boolean => {
  if (!content || typeof content !== 'object') return false;
  const record = content as Record<string, unknown>;
  const keys = Object.keys(record).filter(
    (key) => !AUXILIARY_CONTENT_KEYS.has(key) && record[key] !== undefined && record[key] !== null,
  );
  return keys.length === 1 && keys[0] === 'protocolMessage';
};

export type UpsertFilterOptions = {
  upsertType: string;
  forwardGroups: boolean;
  forwardHistory: boolean;
};

export type MessageLike = {
  key?: { remoteJid?: string | null | undefined } | null | undefined;
  message?: object | null | undefined;
};

/** Motivo para NÃO encaminhar uma mensagem de `messages.upsert`, ou null quando ela deve seguir para a API. */
export const skipReason = (message: MessageLike, options: UpsertFilterOptions): string | null => {
  if (options.upsertType !== 'notify' && !options.forwardHistory) return 'history';
  const remoteJid = message.key?.remoteJid ?? null;
  if (!remoteJid) return 'missing_remote_jid';
  if (isIgnoredChat(remoteJid)) return 'broadcast_or_newsletter';
  if (isGroupJid(remoteJid) && !options.forwardGroups) return 'group';
  if (!message.message) return 'no_content';
  if (isProtocolOnlyMessage(message.message)) return 'protocol_message';
  return null;
};

const HEAVY_KEYS = new Set(['jpegThumbnail', 'thumbnail', 'thumbnailDirectPath', 'streamingSidecar', 'waveform']);

/** Remove miniaturas e afins de uma mensagem serializada (usado só quando ela sozinha estoura o limite). */
export const stripHeavyFields = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) return value.map(stripHeavyFields);
  if (value && typeof value === 'object') {
    const result: JsonRecord = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!HEAVY_KEYS.has(key)) result[key] = stripHeavyFields(entry);
    }
    return result;
  }
  return value;
};

export const jsonByteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

export type ChunkOptions = { maxMessages: number; maxBytes: number };

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxMessages: 20, maxBytes: 512 * 1024 };

/**
 * Divide as mensagens em lotes (cada lote vira um POST) respeitando quantidade e tamanho.
 * Mensagens maiores que o limite sozinhas perdem as miniaturas; se ainda assim não couberem, vão em `dropped`.
 */
export const chunkMessages = (
  messages: JsonRecord[],
  options: ChunkOptions = DEFAULT_CHUNK_OPTIONS,
): { chunks: JsonRecord[][]; dropped: JsonRecord[] } => {
  const chunks: JsonRecord[][] = [];
  const dropped: JsonRecord[] = [];
  let current: JsonRecord[] = [];
  let currentBytes = 0;

  for (const original of messages) {
    let message = original;
    let size = jsonByteLength(message);
    if (size > options.maxBytes) {
      message = stripHeavyFields(message) as JsonRecord;
      size = jsonByteLength(message);
      if (size > options.maxBytes) {
        dropped.push(original);
        continue;
      }
    }

    if (current.length > 0 && (current.length >= options.maxMessages || currentBytes + size > options.maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(message);
    currentBytes += size;
  }

  if (current.length > 0) chunks.push(current);
  return { chunks, dropped };
};

/**
 * Status do Baileys (proto.WebMessageInfo.Status) → string entendida pela API.
 * Strings não numéricas passam por normalizeBrokerStatus na API (apps/api/src/services/tickets/shared/whatsapp.ts),
 * que mapeia corretamente; números passariam pelo mapa numérico da API, deslocado em um em relação ao Baileys.
 */
export const mapAckStatus = (status: unknown): 'FAILED' | 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | null => {
  const numeric = typeof status === 'number' ? status : typeof status === 'string' && status.trim() ? Number(status) : NaN;
  switch (numeric) {
    case 0:
      return 'FAILED';
    case 1:
      return 'PENDING';
    case 2:
      return 'SENT';
    case 3:
      return 'DELIVERED';
    case 4:
    case 5:
      return 'READ';
    default:
      return null;
  }
};

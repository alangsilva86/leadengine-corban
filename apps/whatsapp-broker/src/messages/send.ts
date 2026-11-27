import path from 'node:path';

import type { AnyMessageContent } from 'baileys';

import { toDigits } from './jid.js';

/** Erro de validação do corpo de envio (responde 400 com este código). */
export class SendPayloadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SendPayloadError';
  }
}

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : null;

const readString = (...candidates: unknown[]): string | undefined => {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return undefined;
};

const readNumber = (...candidates: unknown[]): number | undefined => {
  for (const candidate of candidates) {
    const value = typeof candidate === 'string' && candidate.trim() ? Number(candidate) : candidate;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
};

export const MEDIA_TYPES = ['image', 'video', 'audio', 'document'] as const;
export type MediaKind = (typeof MEDIA_TYPES)[number];

const isMediaKind = (value: string): value is MediaKind => (MEDIA_TYPES as readonly string[]).includes(value);

// ---------------------------------------------------------------------------------------------
// vCard
// ---------------------------------------------------------------------------------------------

const escapeVcard = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');

export type VcardInput = {
  name?: string | undefined;
  organization?: string | undefined;
  phones?: { number: string; waId?: string | undefined }[];
  emails?: string[];
};

/** vCard 3.0 no formato que o WhatsApp reconhece (`waid=` faz o app mostrar "Conversar"). */
export const buildVcard = ({ name, organization, phones = [], emails = [] }: VcardInput): string => {
  const displayName = name ?? phones[0]?.number ?? 'Contato';
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${escapeVcard(displayName)}`, `N:;${escapeVcard(displayName)};;;`];
  if (organization) lines.push(`ORG:${escapeVcard(organization)};`);
  for (const phone of phones) {
    const digits = toDigits(phone.waId ?? phone.number);
    const display = phone.number.trim().startsWith('+') ? phone.number.trim() : `+${toDigits(phone.number)}`;
    lines.push(digits ? `TEL;type=CELL;type=VOICE;waid=${digits}:${display}` : `TEL;type=CELL:${display}`);
  }
  for (const email of emails) lines.push(`EMAIL;type=INTERNET:${escapeVcard(email)}`);
  lines.push('END:VCARD');
  return lines.join('\n');
};

const readPhoneList = (value: unknown): { number: string; waId?: string | undefined }[] => {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list
    .map((entry) => {
      if (typeof entry === 'string' || typeof entry === 'number') {
        const number = readString(entry);
        return number ? { number } : null;
      }
      const record = asRecord(entry);
      const number = readString(record?.phoneNumber, record?.number, record?.phone, record?.value);
      return number ? { number, waId: readString(record?.waId, record?.wa_id) } : null;
    })
    .filter((entry): entry is { number: string; waId: string | undefined } => entry !== null);
};

const readEmailList = (value: unknown): string[] => {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list
    .map((entry) => (typeof entry === 'string' ? readString(entry) : readString(asRecord(entry)?.email, asRecord(entry)?.value)))
    .filter((entry): entry is string => Boolean(entry));
};

type ContactCard = { displayName: string; vcard: string };

const toContactCard = (entry: unknown): ContactCard | null => {
  if (typeof entry === 'string') {
    const vcard = entry.trim();
    if (!vcard) return null;
    const fn = /^FN:(.*)$/m.exec(vcard)?.[1]?.trim();
    return { displayName: fn || 'Contato', vcard };
  }

  const record = asRecord(entry);
  if (!record) return null;

  const firstName = readString(record.fullName, record.name, record.displayName, record.formattedName);
  const lastName = readString(record.lastName, record.familyName);
  const name = [firstName, lastName].filter(Boolean).join(' ') || undefined;
  const vcard = readString(record.vcard, record.vCard);
  if (vcard) {
    const fn = /^FN:(.*)$/m.exec(vcard)?.[1]?.trim();
    return { displayName: name ?? (fn || 'Contato'), vcard };
  }

  const phones = readPhoneList(record.phones ?? record.phone ?? record.phoneNumbers);
  const emails = readEmailList(record.emails ?? record.email);
  if (!name && phones.length === 0 && emails.length === 0) return null;

  const organization = readString(record.organization, record.org, record.company);
  return {
    displayName: name ?? phones[0]?.number ?? 'Contato',
    vcard: buildVcard({ name, organization, phones, emails }),
  };
};

// ---------------------------------------------------------------------------------------------
// Conteúdo
// ---------------------------------------------------------------------------------------------

const buildTextContent = (text: string | undefined): AnyMessageContent => {
  if (!text) {
    throw new SendPayloadError('INVALID_PAYLOAD', 'Texto é obrigatório (campo text ou message)');
  }
  // link-preview-js não está instalado: desligamos a geração de prévia para não tentar à toa.
  return { text, linkPreview: null };
};

const buildLocationContent = (body: UnknownRecord): AnyMessageContent => {
  const location = asRecord(body.location);
  const latitude = readNumber(location?.latitude, location?.degreesLatitude, location?.lat);
  const longitude = readNumber(location?.longitude, location?.degreesLongitude, location?.lng, location?.lon);
  if (latitude === undefined || longitude === undefined || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new SendPayloadError('INVALID_PAYLOAD', 'location exige latitude e longitude válidas');
  }
  const name = readString(location?.name);
  const address = readString(location?.address);
  return {
    location: {
      degreesLatitude: latitude,
      degreesLongitude: longitude,
      ...(name ? { name } : {}),
      ...(address ? { address } : {}),
    },
  };
};

const buildContactsContent = (body: UnknownRecord): AnyMessageContent => {
  const sources: unknown[] = [];
  if (Array.isArray(body.contacts)) sources.push(...body.contacts);
  else if (body.contacts) sources.push(body.contacts);
  if (body.contact) sources.push(body.contact);

  const cards = sources.map(toContactCard).filter((card): card is ContactCard => card !== null);
  if (cards.length === 0) {
    throw new SendPayloadError('INVALID_PAYLOAD', 'contact/contacts exige vcard, nome ou telefones');
  }

  return {
    contacts: {
      displayName: cards.length === 1 ? cards[0]!.displayName : `${cards.length} contatos`,
      contacts: cards,
    },
  };
};

const fileNameFromUrl = (url: URL): string | undefined => {
  const base = path.posix.basename(decodeURIComponent(url.pathname));
  return base && base !== '/' ? base : undefined;
};

const OPUS_HINT = /ogg|opus/i;

const buildMediaContent = (kind: MediaKind, body: UnknownRecord): AnyMessageContent => {
  const media = asRecord(body.media);
  const rawUrl = readString(media?.url, media?.mediaUrl, body.mediaUrl);
  let url: URL;
  try {
    url = new URL(rawUrl ?? '');
  } catch {
    throw new SendPayloadError('INVALID_MEDIA_PAYLOAD', 'media.url é obrigatória e precisa ser uma URL absoluta');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SendPayloadError('INVALID_MEDIA_PAYLOAD', 'media.url precisa usar http ou https');
  }

  const mimetype = readString(media?.mimetype, media?.mimeType, body.mimetype, body.mediaMimeType);
  const fileName = readString(media?.fileName, media?.filename, body.fileName, body.mediaFileName);
  const caption = readString(body.caption, body.message, body.text);
  const source = { url: url.toString() };

  switch (kind) {
    case 'image':
      return { image: source, ...(caption ? { caption } : {}), ...(mimetype ? { mimetype } : {}) };
    case 'video':
      return { video: source, ...(caption ? { caption } : {}), ...(mimetype ? { mimetype } : {}) };
    case 'audio': {
      // Áudio não tem legenda no WhatsApp. ogg/opus vai como mensagem de voz (ptt).
      const isVoice = mimetype ? OPUS_HINT.test(mimetype) : /\.(ogg|opus|oga)$/i.test(url.pathname);
      if (isVoice) {
        return { audio: source, ptt: true, mimetype: 'audio/ogg; codecs=opus' };
      }
      return { audio: source, mimetype: mimetype ?? 'audio/mpeg' };
    }
    case 'document':
      return {
        document: source,
        mimetype: mimetype ?? 'application/octet-stream',
        fileName: fileName ?? fileNameFromUrl(url) ?? 'arquivo',
        ...(caption ? { caption } : {}),
      };
  }
};

/** send-media sem `type`: deduz pelo MIME (image/*, video/*, audio/*); o resto vai como documento. */
const inferMediaKind = (body: UnknownRecord): MediaKind => {
  const media = asRecord(body.media);
  const declared = readString(media?.mediaType)?.toLowerCase();
  if (declared && isMediaKind(declared)) return declared;
  const mimetype = readString(media?.mimetype, media?.mimeType, body.mimetype, body.mediaMimeType)?.toLowerCase() ?? '';
  const family = mimetype.split('/')[0] ?? '';
  return isMediaKind(family) && family !== 'document' ? family : 'document';
};

/**
 * Monta o conteúdo do Baileys a partir do corpo enviado pela API (http-transport.ts → send-text/send-media).
 * `template` não existe no WhatsApp Web: vai como texto simples (text/message).
 */
export const buildMessageContent = (body: UnknownRecord, fallbackType: 'text' | 'media'): AnyMessageContent => {
  const type = readString(body.type)?.toLowerCase() ?? (fallbackType === 'media' ? inferMediaKind(body) : 'text');
  const text = readString(body.text, body.message, body.content);

  if (isMediaKind(type)) return buildMediaContent(type, body);

  switch (type) {
    case 'text':
      return buildTextContent(text);
    case 'template':
      return buildTextContent(text);
    case 'location':
      return buildLocationContent(body);
    case 'contact':
    case 'contacts':
      return buildContactsContent(body);
    default:
      throw new SendPayloadError('UNSUPPORTED_MESSAGE_TYPE', `Tipo de mensagem não suportado: ${type}`);
  }
};

/**
 * Mídia que precisa ser baixada antes do envio: o campo (`image`, `video`, `audio`, `document`) e a URL pedida.
 * O broker baixa a URL ele mesmo (src/media/outbound.ts, com a proteção contra SSRF) e troca a fonte pelo Buffer
 * com `withMediaBuffer` — o Baileys nunca recebe uma URL para buscar.
 */
export const mediaSourceOf = (content: AnyMessageContent): { field: MediaKind; url: URL } | null => {
  const record = content as UnknownRecord;
  for (const field of MEDIA_TYPES) {
    const url = readString(asRecord(record[field])?.url);
    if (url) return { field, url: new URL(url) };
  }
  return null;
};

export const withMediaBuffer = (content: AnyMessageContent, field: MediaKind, buffer: Buffer): AnyMessageContent =>
  ({ ...content, [field]: buffer }) as AnyMessageContent;

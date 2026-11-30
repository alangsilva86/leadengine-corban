import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Envelope do webhook da Meta (docs/meta-channels.md § 6 "Webhook") e explosão do lote em eventos duráveis.
 *
 *   { object: 'page' | 'instagram', entry: [{ id, time, messaging?: [...], standby?: [...], changes?: [{ field, value }] }] }
 *
 * Cada item vira uma linha de `meta_webhook_events` com `eventKey` determinístico: o mesmo evento reenviado pela Meta
 * (ela repete até receber 200) cai no mesmo `eventKey` e é descartado pelo `skipDuplicates`.
 */

export type MetaWebhookObject = 'page' | 'instagram';

export type MetaMessagingAttachment = {
  type?: string;
  payload?: Record<string, unknown> | null;
  title?: string;
  url?: string;
};

export type MetaReferral = {
  ref?: string;
  source?: string;
  type?: string;
  ad_id?: string;
  referer_uri?: string;
  ads_context_data?: {
    ad_title?: string;
    photo_url?: string;
    video_url?: string;
    post_id?: string;
    product_id?: string;
  };
};

export type MetaMessagingEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_deleted?: boolean;
    is_unsupported?: boolean;
    app_id?: number | string;
    metadata?: string;
    attachments?: MetaMessagingAttachment[];
    quick_reply?: { payload?: string };
    reply_to?: { mid?: string; story?: { id?: string; url?: string } };
    referral?: MetaReferral;
  };
  read?: { watermark?: number; mid?: string };
  delivery?: { mids?: string[]; watermark?: number };
  reaction?: { mid?: string; action?: 'react' | 'unreact' | string; reaction?: string; emoji?: string };
  postback?: { mid?: string; title?: string; payload?: string; referral?: MetaReferral };
  referral?: MetaReferral;
  message_edit?: { mid?: string; text?: string; num_edit?: number };
  [key: string]: unknown;
};

export type MetaWebhookChange = { field?: string; value?: Record<string, unknown> | null };

export type MetaWebhookEntry = {
  id?: string;
  time?: number;
  messaging?: MetaMessagingEvent[];
  standby?: MetaMessagingEvent[];
  changes?: MetaWebhookChange[];
};

export type MetaWebhookBody = { object?: string; entry?: MetaWebhookEntry[] };

/** O que fica em `meta_webhook_events.payload`. `threadKey` ordena os eventos da mesma conversa (ver worker). */
export type StoredMetaWebhookPayload = {
  object: MetaWebhookObject;
  field: string;
  entryId: string;
  entryTime: number | null;
  /** Contraparte da conversa (PSID/IGSID). NULL para eventos sem conversa (leadgen). */
  threadKey: string | null;
  event: Record<string, unknown>;
};

export type ExplodedMetaWebhookEvent = {
  eventKey: string;
  object: MetaWebhookObject;
  field: string;
  assetId: string;
  occurredAt: Date;
  payload: StoredMetaWebhookPayload;
};

const SIGNATURE_PREFIX = 'sha256=';

/**
 * Confere `X-Hub-Signature-256` (HMAC-SHA256 do corpo bruto com o segredo do app). O corpo precisa ser o recebido,
 * byte a byte: a Meta assina o JSON com unicode escapado (`é`) e um JSON.stringify do objeto não bate.
 */
export const verifyMetaSignature = (rawBody: Buffer, header: string | null | undefined, appSecret: string): boolean => {
  if (typeof header !== 'string') return false;
  const value = header.trim();
  if (!value.toLowerCase().startsWith(SIGNATURE_PREFIX)) return false;
  const hex = value.slice(SIGNATURE_PREFIX.length);
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const received = Buffer.from(hex, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
};

const asString = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
};

/** Segundos ou milissegundos (a Meta usa os dois) → milissegundos. */
export const normalizeMetaTimestamp = (value: unknown): number | null => {
  const numeric = typeof value === 'string' ? Number(value) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Quem é o cliente na conversa: no eco a Página é o remetente e o cliente é o destinatário. */
export const resolveCounterpartId = (event: MetaMessagingEvent): string | null =>
  event.message?.is_echo ? asString(event.recipient?.id) : asString(event.sender?.id);

/**
 * Identidade do evento de mensagens (o que torna um reenvio igual ao original). Mensagem apagada e editada têm o
 * mesmo `mid` da original, por isso entram com prefixo próprio.
 */
const messagingIdentity = (event: MetaMessagingEvent): string => {
  const sender = asString(event.sender?.id) ?? '';
  const timestamp = asString(event.timestamp) ?? '';
  const message = event.message;
  if (message?.mid) {
    if (message.is_deleted) return `message_deleted:${message.mid}`;
    return `message:${message.mid}`;
  }
  if (event.message_edit?.mid) return `message_edit:${event.message_edit.mid}:${event.message_edit.num_edit ?? timestamp}`;
  if (event.reaction) {
    const { mid, action, reaction, emoji } = event.reaction;
    return `reaction:${mid ?? ''}:${action ?? ''}:${emoji ?? reaction ?? ''}:${sender}:${timestamp}`;
  }
  if (event.read) return `read:${sender}:${asString(event.read.watermark) ?? event.read.mid ?? timestamp}`;
  if (event.delivery) {
    const mids = [...(event.delivery.mids ?? [])].sort().join(',');
    return `delivery:${sender}:${mids}:${asString(event.delivery.watermark) ?? ''}`;
  }
  if (event.postback) {
    return event.postback.mid
      ? `postback:${event.postback.mid}`
      : `postback:${sender}:${timestamp}:${event.postback.payload ?? ''}`;
  }
  if (event.referral) return `referral:${sender}:${timestamp}:${event.referral.ref ?? event.referral.ad_id ?? ''}`;
  // Tipo que não tratamos (optin, account_linking…): o próprio conteúdo é a identidade (reenvio = mesmo JSON).
  return `raw:${sha256(JSON.stringify(event))}`;
};

const changeIdentity = (change: MetaWebhookChange): string => {
  const value = change.value ?? {};
  const leadgenId = asString(value['leadgen_id']);
  if (leadgenId) return `leadgen:${leadgenId}`;
  return `raw:${sha256(JSON.stringify(value))}`;
};

export const buildMetaEventKey = (object: string, field: string, entryId: string, identity: string): string =>
  sha256(JSON.stringify([object, field, entryId, identity]));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Lote → eventos. Ignora o que não é `page`/`instagram` e entradas sem `id`. Dentro do mesmo lote, eventos repetidos
 * (mesma chave) saem uma vez só.
 */
export const explodeMetaWebhookBody = (body: unknown, now: Date = new Date()): ExplodedMetaWebhookEvent[] => {
  if (!isRecord(body)) return [];
  const object = body['object'];
  if (object !== 'page' && object !== 'instagram') return [];
  const entries = Array.isArray(body['entry']) ? (body['entry'] as unknown[]) : [];
  const events = new Map<string, ExplodedMetaWebhookEvent>();

  const push = (entry: MetaWebhookEntry, entryId: string, field: string, identity: string, event: Record<string, unknown>, threadKey: string | null, timestamp: unknown) => {
    const entryTime = normalizeMetaTimestamp(entry.time);
    const occurredMs = normalizeMetaTimestamp(timestamp) ?? entryTime ?? now.getTime();
    const eventKey = buildMetaEventKey(object, field, entryId, identity);
    if (events.has(eventKey)) return;
    events.set(eventKey, {
      eventKey,
      object,
      field,
      assetId: entryId,
      occurredAt: new Date(occurredMs),
      payload: { object, field, entryId, entryTime, threadKey, event },
    });
  };

  for (const rawEntry of entries) {
    if (!isRecord(rawEntry)) continue;
    const entry = rawEntry as MetaWebhookEntry;
    const entryId = asString(entry.id);
    if (!entryId) continue;

    for (const [field, list] of [['messaging', entry.messaging], ['standby', entry.standby]] as const) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!isRecord(item)) continue;
        const event = item as MetaMessagingEvent;
        push(entry, entryId, field, messagingIdentity(event), item, resolveCounterpartId(event), event.timestamp);
      }
    }

    if (Array.isArray(entry.changes)) {
      for (const change of entry.changes) {
        if (!isRecord(change)) continue;
        const field = asString(change.field);
        if (!field) continue;
        const value = isRecord(change.value) ? change.value : {};
        push(entry, entryId, field, changeIdentity({ field, value }), value, null, value['created_time']);
      }
    }
  }

  return [...events.values()];
};

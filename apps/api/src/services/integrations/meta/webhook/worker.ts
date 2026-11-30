import { Prisma, type MetaAssetKind, type MetaWebhookEvent } from '@prisma/client';

import { logger } from '../../../../config/logger';
import { prisma } from '../../../../lib/prisma';
import { findAssetByExternalId } from '../connection';
import { handleLeadgenWebhookEvent } from '../leads';
import { processMetaMessagingEvent } from '../messaging/inbound';
import type { MetaMessagingEvent, StoredMetaWebhookPayload } from './events';
import { normalizeMetaTimestamp } from './events';

/**
 * Worker da caixa de entrada do webhook da Meta (docs/meta-channels.md § 6 "Worker"), no molde de
 * features/whatsapp-inbound/services/inbound-queue.ts:
 *
 *   - pega um evento por vez com lease (FOR UPDATE SKIP LOCKED), em ordem de `occurredAt`; um evento só é pego se
 *     nenhum evento mais antigo da mesma conversa (ativo + `payload.threadKey`) ainda estiver pendente;
 *   - resolve o tenant pelo MetaAsset (`page` → FACEBOOK_PAGE, `instagram` → INSTAGRAM_ACCOUNT; `entry.id` =
 *     externalId); sem ativo → concluído e ignorado;
 *   - retry exponencial (5 s, 10 s, 20 s…), 8 tentativas, depois `failedAt`; `lastError` sem segredo.
 */

export const META_WEBHOOK_MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 5000;
const LEASE_INTERVAL = '2 minutes';
const RETENTION_DAYS = 7;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

const assetKindForObject = (object: string): MetaAssetKind | null =>
  object === 'page' ? 'FACEBOOK_PAGE' : object === 'instagram' ? 'INSTAGRAM_ACCOUNT' : null;

/** Mensagem curta e sem segredo para `lastError` (tokens nunca entram em erro da Graph, mas por garantia). */
export const sanitizeMetaError = (error: unknown): string => {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return raw
    .replace(/(access_token|appsecret_proof|token)=[^&\s"]+/gi, '$1=***')
    .replace(/EAA[A-Za-z0-9]{20,}/g, '***')
    .slice(0, 500);
};

const claimNextEvent = async (): Promise<MetaWebhookEvent | null> => {
  const [claimed] = await prisma.$queryRaw<MetaWebhookEvent[]>`
    WITH candidate AS (
      SELECT e."id" FROM "meta_webhook_events" e
      WHERE e."completedAt" IS NULL AND e."failedAt" IS NULL
        AND e."nextAttemptAt" <= CURRENT_TIMESTAMP
        AND (e."leaseUntil" IS NULL OR e."leaseUntil" <= CURRENT_TIMESTAMP)
        AND NOT EXISTS (
          SELECT 1 FROM "meta_webhook_events" p
          WHERE p."assetId" = e."assetId"
            AND p."occurredAt" < e."occurredAt"
            AND p."completedAt" IS NULL AND p."failedAt" IS NULL
            AND p."payload"->>'threadKey' = e."payload"->>'threadKey'
        )
      ORDER BY e."occurredAt", e."createdAt"
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE "meta_webhook_events" e SET
      "attempts" = e."attempts" + 1,
      "leaseUntil" = CURRENT_TIMESTAMP + ${LEASE_INTERVAL}::interval
    FROM candidate WHERE e."id" = candidate."id"
    RETURNING e.*
  `;
  return claimed ?? null;
};

type ProcessOutcome = { tenantId: string | null; result: 'processed' | 'ignored' };

const readPayload = (event: MetaWebhookEvent): StoredMetaWebhookPayload | null => {
  const payload = event.payload as unknown;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as StoredMetaWebhookPayload;
  return record.event && typeof record.event === 'object' ? record : null;
};

const readString = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
};

/** Processa um evento já reivindicado. Lança para pedir nova tentativa. */
export const processMetaWebhookEvent = async (event: MetaWebhookEvent): Promise<ProcessOutcome> => {
  const payload = readPayload(event);
  const kind = assetKindForObject(event.object);
  if (!payload || !kind) return { tenantId: null, result: 'ignored' };

  const asset = await findAssetByExternalId(kind, event.assetId);
  if (!asset) {
    logger.info('integrations.meta.webhook.unknown_asset', { object: event.object, field: event.field, assetId: event.assetId });
    return { tenantId: null, result: 'ignored' };
  }

  await prisma.metaAsset.update({ where: { id: asset.id }, data: { lastEventAt: new Date() } });

  if (event.field === 'leadgen') {
    const value = payload.event;
    const leadgenId = readString(value['leadgen_id']);
    const formId = readString(value['form_id']);
    if (!leadgenId || !formId) return { tenantId: asset.tenantId, result: 'ignored' };
    const createdMs = normalizeMetaTimestamp(value['created_time']);
    await handleLeadgenWebhookEvent({
      tenantId: asset.tenantId,
      pageId: readString(value['page_id']) ?? asset.pageId,
      leadgenId,
      formId,
      adId: readString(value['ad_id']),
      adgroupId: readString(value['adgroup_id']),
      createdTime: createdMs !== null ? Math.floor(createdMs / 1000) : null,
    });
    return { tenantId: asset.tenantId, result: 'processed' };
  }

  if (event.field === 'messaging') {
    if (!asset.messagingEnabled) return { tenantId: asset.tenantId, result: 'ignored' };
    const result = await processMetaMessagingEvent({
      asset,
      event: payload.event as MetaMessagingEvent,
      occurredAt: event.occurredAt,
    });
    return { tenantId: asset.tenantId, result };
  }

  // `standby` (outro app é o dono da conversa): só fica registrado, sem resposta automática. Outros campos: ignorados.
  return { tenantId: asset.tenantId, result: 'ignored' };
};

export const processMetaWebhookEvents = async (limit = 20): Promise<number> => {
  let handled = 0;
  for (let index = 0; index < limit; index += 1) {
    const claimed = await claimNextEvent();
    if (!claimed) break;
    handled += 1;
    const scope = { id: claimed.id, attempts: claimed.attempts };
    try {
      const outcome = await processMetaWebhookEvent(claimed);
      await prisma.metaWebhookEvent.updateMany({
        where: scope,
        data: {
          completedAt: new Date(),
          leaseUntil: null,
          lastError: null,
          tenantId: outcome.tenantId,
          // Conteúdo das mensagens não fica guardado depois de processado (o eventKey basta para o dedupe).
          payload: Prisma.DbNull,
        },
      });
    } catch (error) {
      const exhausted = claimed.attempts >= META_WEBHOOK_MAX_ATTEMPTS;
      const lastError = sanitizeMetaError(error);
      await prisma.metaWebhookEvent.updateMany({
        where: scope,
        data: {
          leaseUntil: null,
          lastError,
          failedAt: exhausted ? new Date() : null,
          nextAttemptAt: new Date(Date.now() + RETRY_BASE_MS * 2 ** (claimed.attempts - 1)),
        },
      });
      const log = exhausted ? logger.error.bind(logger) : logger.warn.bind(logger);
      log('integrations.meta.webhook.event_failed', {
        eventId: claimed.id,
        object: claimed.object,
        field: claimed.field,
        assetId: claimed.assetId,
        attempt: claimed.attempts,
        exhausted,
        error: lastError,
      });
    }
  }
  return handled;
};

/** Apaga eventos concluídos há mais de 7 dias (a Meta não reenvia depois disso; o eventKey já não é necessário). */
export const purgeOldMetaWebhookEvents = async (now = new Date()): Promise<number> => {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const result = await prisma.metaWebhookEvent.deleteMany({ where: { completedAt: { lt: cutoff } } });
  return result.count;
};

export const startMetaWebhookWorker = (): (() => void) => {
  let running = false;
  let lastCleanup = 0;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      await processMetaWebhookEvents();
      if (Date.now() - lastCleanup > CLEANUP_EVERY_MS) {
        lastCleanup = Date.now();
        await purgeOldMetaWebhookEvents();
      }
    })()
      .catch((error: unknown) => {
        logger.warn('integrations.meta.webhook.worker_unavailable', { error: sanitizeMetaError(error) });
      })
      .finally(() => {
        running = false;
      });
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
};

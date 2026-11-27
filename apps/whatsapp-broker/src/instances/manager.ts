import { release } from 'node:os';
import path from 'node:path';

import makeWASocket, { type BaileysEventMap, type WAMessageUpdate, type WAVersion } from 'baileys';
import type { Logger } from 'pino';
import QRCode from 'qrcode';

import type { BrokerConfig } from '../config.js';
import { BrokerError, instanceNotFound, sessionNotConnected } from '../errors.js';
import { downloadMedia, MediaRequestError, MediaTimeoutError, MediaTooLargeError, type Downloader } from '../media/download.js';
import {
  createOutboundMediaFetcher,
  MediaFetchError,
  MediaUrlNotAllowedError,
  type OutboundMediaFetcher,
} from '../media/outbound.js';
import { IdempotencyInDoubtError, IdempotencyStore } from '../messages/idempotency.js';
import {
  InvalidRecipientError,
  isGroupJid,
  isIgnoredChat,
  JidResolver,
  RecipientNotOnWhatsAppError,
} from '../messages/jid.js';
import { buildMessageContent, mediaSourceOf, SendPayloadError, withMediaBuffer } from '../messages/send.js';
import {
  INSTANCE_STATE_KEYS,
  type BrokerService,
  type CreateInstanceInput,
  type InstanceStatePayload,
  type InstanceView,
  type QrStatusView,
  type SendKind,
  type SendResult,
} from '../service.js';
import { rewriteLidAddressing } from '../webhook/addressing.js';
import type { WebhookEvent } from '../webhook/dispatcher.js';
import { chunkMessages, mapAckStatus, serializeMessage, skipReason, type JsonRecord } from '../webhook/serialize.js';
import { reachoutAckErrorOf } from './account-signals.js';
import { isPaired, readCredsFile, useAtomicFileAuthState, type FileAuthState } from './auth-state.js';
import { InstanceRegistry, type InstanceMeta } from './registry.js';
import { toApiStatus, WhatsAppSession, type SocketFactory } from './session.js';
import { createVersionResolver } from './version.js';

export type WebhookSink = { enqueue(event: WebhookEvent, url: string | null): void };

export type SessionManagerOptions = {
  config: BrokerConfig;
  logger: Logger;
  webhook: WebhookSink;
  registry?: InstanceRegistry;
  createSocket?: SocketFactory;
  loadAuthState?: (dir: string, logger: Logger) => Promise<FileAuthState>;
  resolveVersion?: () => Promise<WAVersion>;
  renderQr?: (qr: string) => Promise<string>;
  downloader?: Downloader;
  /** Download de `media.url` no send-media (padrão: com a política de BROKER_MEDIA_ALLOWED_HOSTS/NODE_ENV). */
  fetchMedia?: OutboundMediaFetcher;
  now?: () => number;
};

const ACK_CHUNK_SIZE = 50;
/** Journal das Idempotency-Key de envio (ver IdempotencyStore). */
export const IDEMPOTENCY_JOURNAL_FILE = 'idempotency.jsonl';

const isSendResult = (value: unknown): value is SendResult => {
  const record = value as Partial<SendResult> | null;
  return Boolean(
    record &&
      typeof record.id === 'string' &&
      typeof record.messageId === 'string' &&
      record.status === 'SENT' &&
      typeof record.timestamp === 'string',
  );
};

export const renderQrDataUrl = (qr: string): Promise<string> =>
  QRCode.toDataURL(qr, { errorCorrectionLevel: 'M', margin: 1, width: 320 });

export class SessionManager implements BrokerService {
  private readonly sessions = new Map<string, WhatsAppSession>();
  private readonly registry: InstanceRegistry;
  private readonly jidResolvers = new Map<string, JidResolver>();
  private readonly idempotency: IdempotencyStore<SendResult>;
  private readonly fetchMedia: OutboundMediaFetcher;
  private readonly baileysLogger: Logger;
  private readonly resolveVersion: () => Promise<WAVersion>;
  /** Último WHATSAPP_INSTANCE_STATE enfileirado por instância (sem o timestamp), para deduplicar. */
  private readonly lastStatePayloads = new Map<string, string>();
  /** Escritas de meta.json em série por instância (o delete espera a última antes de apagar o diretório). */
  private readonly metaWrites = new Map<string, Promise<void>>();
  /** Instâncias sendo apagadas: não publicam estado nem regravam meta.json. */
  private readonly removing = new Set<string>();

  constructor(private readonly options: SessionManagerOptions) {
    this.registry = options.registry ?? new InstanceRegistry(options.config.dataDir);
    this.idempotency = new IdempotencyStore<SendResult>({
      ...(options.now ? { now: options.now } : {}),
      journal: {
        file: path.join(options.config.dataDir, IDEMPOTENCY_JOURNAL_FILE),
        logger: options.logger.child({ module: 'idempotency' }),
        isValue: isSendResult,
      },
    });
    this.fetchMedia = options.fetchMedia ?? createOutboundMediaFetcher(options.config.media);
    this.baileysLogger = options.logger.child({ module: 'baileys' }, { level: options.config.baileysLogLevel });
    this.resolveVersion =
      options.resolveVersion ??
      createVersionResolver({ logger: options.logger.child({ module: 'wa-version' }), override: options.config.waVersion });
  }

  private get logger(): Logger {
    return this.options.logger;
  }

  /** Carrega o registro e reconecta as instâncias que já têm aparelho pareado. */
  async init(): Promise<void> {
    // Antes de aceitar qualquer envio: chaves de antes do restart (inclusive as "em andamento") valem já.
    await this.idempotency.load();
    const metas = await this.registry.load((dir, error) =>
      this.logger.error({ dir, error }, 'meta.json inválido; instância ignorada'),
    );
    let autoStarted = 0;
    for (const meta of metas) {
      const creds = await readCredsFile(this.registry.authDirFor(meta.id));
      const paired = isPaired(creds);
      // Sem aparelho pareado não há conta: data de conexão e sinais guardados são de um vínculo anterior (ex.: o
      // processo morreu entre apagar as credenciais e salvar o meta.json). Não podem chegar à API.
      const stale = !paired && Boolean(meta.firstConnectedAt || meta.firstConnectedCredsId || meta.accountState);
      if (stale) {
        meta.firstConnectedAt = null;
        meta.firstConnectedCredsId = null;
        delete meta.accountState;
      }
      const session = this.createSession(meta);
      this.sessions.set(meta.id, session);
      if (stale) await this.persistMeta(session);
      if (!paired) continue;
      if (!session.mayStart('boot')) {
        const { lastError, banEndsAt } = session.view();
        this.logger.warn({ instanceId: meta.id, lastError, banEndsAt }, 'número banido/bloqueado: não reconecta no boot');
        continue;
      }
      autoStarted += 1;
      session.start().catch((error: unknown) => this.logger.error({ error, instanceId: meta.id }, 'falha ao reconectar no boot'));
    }
    this.logger.info({ instances: metas.length, autoStarted }, 'registro de instâncias carregado');
  }

  private createSession(meta: InstanceMeta): WhatsAppSession {
    return new WhatsAppSession({
      meta,
      authDir: this.registry.authDirFor(meta.id),
      logger: this.logger,
      baileysLogger: this.baileysLogger.child({ instanceId: meta.id }),
      browser: [this.options.config.browserName, 'Chrome', release()],
      createSocket: this.options.createSocket ?? ((config) => makeWASocket(config)),
      loadAuthState: (dir) => (this.options.loadAuthState ?? useAtomicFileAuthState)(dir, this.logger),
      wipeAuthDir: () => this.registry.wipeAuth(meta.id),
      resolveVersion: this.resolveVersion,
      renderQr: this.options.renderQr ?? renderQrDataUrl,
      hooks: {
        onMessagesUpsert: (session, event) => this.forwardUpsert(session, event),
        onMessagesUpdate: (session, updates) => this.forwardUpdates(session, updates),
        onStateChange: (session) => this.publishState(session),
        persistMeta: (session) => this.persistMeta(session),
      },
      ...(this.options.now ? { now: this.options.now } : {}),
    });
  }

  private requireSession(id: string): WhatsAppSession {
    const session = this.sessions.get(id);
    if (!session) throw instanceNotFound(id);
    return session;
  }

  private toView(session: WhatsAppSession): InstanceView {
    const meta = session.meta;
    const state = session.view();
    return {
      id: meta.id,
      instanceId: meta.id,
      name: meta.name,
      tenantId: meta.tenantId,
      status: toApiStatus(state.status, session.paired),
      connected: state.connected,
      phoneNumber: state.phoneNumber,
      jid: state.jid,
      qr: state.qr,
      qrExpiresAt: state.qrExpiresAt,
      createdAt: meta.createdAt,
      lastActivity: state.lastActivity,
      lastDisconnect: state.lastDisconnect,
      lastError: state.lastError,
      restrictionActive: state.restrictionActive,
      restrictionEndsAt: state.restrictionEndsAt,
      restrictionType: state.restrictionType,
      newChatCapStatus: state.newChatCapStatus,
      newChatQuotaTotal: state.newChatQuotaTotal,
      newChatQuotaUsed: state.newChatQuotaUsed,
      newChatCycleEndsAt: state.newChatCycleEndsAt,
      banReasonCode: state.banReasonCode,
      banEndsAt: state.banEndsAt,
      firstConnectedAt: state.firstConnectedAt,
    };
  }

  private isLive(session: WhatsAppSession): boolean {
    return this.sessions.get(session.id) === session && !this.removing.has(session.id);
  }

  /** Grava meta.json da sessão (em série por instância; nada depois que a instância começou a ser apagada). */
  private persistMeta(session: WhatsAppSession): Promise<void> {
    const id = session.id;
    const write = (this.metaWrites.get(id) ?? Promise.resolve())
      .then(async () => {
        if (this.isLive(session)) await this.registry.save(session.meta);
      })
      .catch((error: unknown) => this.logger.error({ error, instanceId: id }, 'falha ao salvar meta.json'));
    this.metaWrites.set(id, write);
    void write.then(() => {
      if (this.metaWrites.get(id) === write) this.metaWrites.delete(id);
    });
    return write;
  }

  /**
   * WHATSAPP_INSTANCE_STATE: só quando algum campo mudou desde o último enfileirado (mesma fila, assinatura e
   * retry dos outros eventos). O QR não vai no evento, e durante o pareamento o status informado fica
   * `disconnected` (toApiStatus): QRs novos não geram eventos. A API pode ler os mesmos campos em GET /instances.
   */
  private publishState(session: WhatsAppSession): void {
    if (!this.isLive(session)) return;
    const view = this.toView(session);
    const payload = {} as Record<keyof InstanceStatePayload, unknown>;
    for (const key of INSTANCE_STATE_KEYS) payload[key] = view[key];
    const fingerprint = JSON.stringify(payload);
    if (this.lastStatePayloads.get(session.id) === fingerprint) return;
    this.lastStatePayloads.set(session.id, fingerprint);
    this.options.webhook.enqueue(
      {
        event: 'WHATSAPP_INSTANCE_STATE',
        instanceId: session.meta.id,
        tenantId: session.meta.tenantId,
        payload: { ...payload, timestamp: this.options.now?.() ?? Date.now() },
      },
      this.webhookUrlFor(session.meta),
    );
  }

  list(tenantId?: string | null): InstanceView[] {
    return [...this.sessions.values()]
      .filter((session) => !tenantId || session.meta.tenantId === tenantId)
      .map((session) => this.toView(session));
  }

  get(id: string): InstanceView | null {
    const session = this.sessions.get(id);
    return session ? this.toView(session) : null;
  }

  async create(input: CreateInstanceInput): Promise<{ created: boolean; instance: InstanceView }> {
    const existing = this.sessions.get(input.id);
    if (existing) {
      if (existing.meta.tenantId !== input.tenantId) {
        throw new BrokerError(409, 'INSTANCE_ALREADY_EXISTS', `A instância "${input.id}" já pertence a outro tenant`);
      }
      // Mesmo id e tenant: idempotente. Garante que a sessão esteja subindo para o QR aparecer logo.
      if (!existing.isRunning() && existing.status !== 'connected' && existing.mayStart('lazy')) {
        existing.start().catch((error: unknown) => this.logger.error({ error, instanceId: input.id }, 'falha ao iniciar sessão'));
      }
      return { created: false, instance: this.toView(existing) };
    }

    const meta: InstanceMeta = {
      id: input.id,
      name: input.name,
      tenantId: input.tenantId,
      webhookUrl: input.webhookUrl,
      createdAt: new Date(this.options.now?.() ?? Date.now()).toISOString(),
    };
    const session = this.createSession(meta);
    // Reserva o id antes de qualquer await: um create concorrente com o mesmo id cai no ramo idempotente.
    this.sessions.set(meta.id, session);
    try {
      await this.registry.wipeAuth(meta.id); // nunca herdar credenciais órfãs de uma instância apagada à mão
      await this.registry.save(meta);
    } catch (error) {
      this.sessions.delete(meta.id);
      throw error;
    }

    this.logger.info({ instanceId: meta.id, tenantId: meta.tenantId }, 'instância criada');
    session.start().catch((error: unknown) => this.logger.error({ error, instanceId: meta.id }, 'falha ao iniciar sessão'));
    return { created: true, instance: this.toView(session) };
  }

  async qrStatus(id: string): Promise<QrStatusView> {
    const session = this.requireSession(id);
    if (!session.isRunning() && session.status !== 'connected' && session.mayStart('lazy')) {
      // Sessão parada (QRs expiraram, logout, boot sem pareamento): sobe de novo; o QR chega em 1-3s.
      // Número banido (402 antes de banEndsAt) ou bloqueado (403/406, intervalo mínimo) não sobe.
      session.start().catch((error: unknown) => this.logger.error({ error, instanceId: id }, 'falha ao iniciar sessão'));
    }
    const view = this.toView(session);
    return { ...view, qrCode: view.qr, expiresAt: view.qrExpiresAt };
  }

  async logout(id: string): Promise<void> {
    const session = this.requireSession(id);
    const wasConnected = await session.logout();
    this.jidResolvers.get(id)?.clear();
    if (!wasConnected) throw sessionNotConnected(id);
  }

  async wipe(id: string): Promise<void> {
    const session = this.requireSession(id);
    await session.wipe();
    this.jidResolvers.get(id)?.clear();
  }

  async remove(id: string): Promise<void> {
    const session = this.requireSession(id);
    this.removing.add(id);
    // Nenhum start (QR consultado durante o delete, reconexão agendada) pode subir socket para a instância apagada.
    session.dispose();
    try {
      if (session.status === 'connected') {
        await session.logout().catch((error: unknown) => this.logger.warn({ error, instanceId: id }, 'logout ao remover falhou'));
      } else {
        await session.wipe();
      }
      this.sessions.delete(id);
      this.jidResolvers.delete(id);
      this.lastStatePayloads.delete(id);
      this.idempotency.deleteByPrefix(`${id}\u0000`);
      await this.metaWrites.get(id);
      await this.registry.remove(id);
    } catch (error) {
      if (this.sessions.get(id) === session) session.revive();
      throw error;
    } finally {
      this.removing.delete(id);
    }
    this.logger.info({ instanceId: id }, 'instância removida');
  }

  async send(
    id: string,
    body: Record<string, unknown>,
    options: { kind: SendKind; idempotencyKey?: string | null },
  ): Promise<{ result: SendResult; replayed: boolean }> {
    const session = this.requireSession(id);
    const key = options.idempotencyKey ? `${id}\u0000${options.idempotencyKey}` : null;

    try {
      const { value, replayed } = await this.idempotency.run(key, async (context) => {
        let content;
        try {
          content = buildMessageContent(body, options.kind);
        } catch (error) {
          if (error instanceof SendPayloadError) throw new BrokerError(400, error.code, error.message);
          throw error;
        }

        const sock = session.connectedSocket();
        if (!sock) throw sessionNotConnected(id);

        const to = typeof body.to === 'string' ? body.to : '';
        let jid: string;
        try {
          jid = await this.resolverFor(id).resolve(to, (...numbers) => sock.onWhatsApp(...numbers));
        } catch (error) {
          if (error instanceof RecipientNotOnWhatsAppError || error instanceof InvalidRecipientError) {
            throw new BrokerError(422, 'INVALID_TO', error.message);
          }
          throw new BrokerError(502, 'RECIPIENT_LOOKUP_FAILED', 'Falha ao consultar o número no WhatsApp');
        }

        const media = mediaSourceOf(content);
        if (media) content = withMediaBuffer(content, media.field, await this.downloadForSend(id, media.url));

        // Daqui em diante o envio pode sair: a chave vai para o journal como "em andamento" antes do sendMessage.
        await context.beginSend();
        const sent = await session.sendMessage(jid, content);
        const messageId = sent.key.id!;
        return { id: messageId, messageId, status: 'SENT', timestamp: new Date(this.options.now?.() ?? Date.now()).toISOString() };
      });
      return { result: value, replayed };
    } catch (error) {
      if (error instanceof IdempotencyInDoubtError) {
        this.logger.warn({ instanceId: id, idempotencyKey: options.idempotencyKey }, 'retry de envio com resultado desconhecido: não reenviado');
        // 5xx de propósito: a API trata >= 500 como "resultado incerto" (mantém PENDING, não marca falha nem reenvia).
        throw new BrokerError(502, 'SEND_OUTCOME_UNKNOWN', error.message);
      }
      throw error;
    }
  }

  /**
   * Baixa `media.url` antes do envio (SSRF: ver src/media/outbound.ts). Nada foi enviado se isto falhar, por isso as
   * falhas são 4xx: `400 MEDIA_URL_NOT_ALLOWED` (política), `413 MEDIA_TOO_LARGE` e `424 MEDIA_FETCH_FAILED`.
   */
  private async downloadForSend(id: string, url: URL): Promise<Buffer> {
    try {
      return (await this.fetchMedia(url)).buffer;
    } catch (error) {
      if (error instanceof MediaUrlNotAllowedError) {
        this.logger.warn({ instanceId: id, host: url.hostname, reason: error.reason }, 'media.url recusada');
        // `reason` no topo (contrato do broker) e em `details.reason` (mesmo formato do erro da API).
        throw new BrokerError(400, 'MEDIA_URL_NOT_ALLOWED', error.message, { reason: error.reason, details: { reason: error.reason } });
      }
      if (error instanceof MediaTooLargeError) throw new BrokerError(413, 'MEDIA_TOO_LARGE', error.message);
      const reason = error instanceof MediaTimeoutError ? 'TIMEOUT' : error instanceof MediaFetchError ? error.reason : 'NETWORK_ERROR';
      // Só o host no log: a URL é assinada (o token daria acesso ao arquivo).
      this.logger.warn({ instanceId: id, host: url.hostname, reason, error }, 'falha ao baixar media.url para envio');
      throw new BrokerError(424, 'MEDIA_FETCH_FAILED', 'Não foi possível baixar a mídia de media.url', { reason, details: { reason } });
    }
  }

  private resolverFor(id: string): JidResolver {
    let resolver = this.jidResolvers.get(id);
    if (!resolver) {
      resolver = new JidResolver(this.options.now ? { now: this.options.now } : {});
      this.jidResolvers.set(id, resolver);
    }
    return resolver;
  }

  async downloadMedia(id: string, body: Record<string, unknown>) {
    this.requireSession(id);
    try {
      return await downloadMedia(body, this.options.downloader ? { downloader: this.options.downloader } : {});
    } catch (error) {
      if (error instanceof MediaRequestError) throw new BrokerError(400, 'INVALID_MEDIA_REQUEST', error.message);
      if (error instanceof MediaTooLargeError) throw new BrokerError(413, 'MEDIA_TOO_LARGE', error.message);
      if (error instanceof MediaTimeoutError) throw new BrokerError(504, 'MEDIA_DOWNLOAD_TIMEOUT', error.message);
      this.logger.warn({ error, instanceId: id }, 'falha ao baixar mídia');
      throw new BrokerError(502, 'MEDIA_DOWNLOAD_FAILED', 'Falha ao baixar a mídia do WhatsApp');
    }
  }

  async pair(id: string, phoneNumber: string): Promise<{ pairingCode: string }> {
    const session = this.requireSession(id);
    const pairingCode = await session.requestPairingCode(phoneNumber);
    return { pairingCode };
  }

  /** Fecha os sockets sem deslogar e espera os eventos já recebidos irem para a fila do webhook. */
  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        await session.shutdown().catch((error: unknown) => this.logger.warn({ error, instanceId: session.id }, 'erro ao encerrar sessão'));
        await session.idle();
      }),
    );
    await Promise.all(this.metaWrites.values());
    await this.idempotency.close();
  }

  // -------------------------------------------------------------------------------------------
  // Eventos → webhook
  // -------------------------------------------------------------------------------------------

  private webhookUrlFor(meta: InstanceMeta): string | null {
    return meta.webhookUrl ?? this.options.config.webhook.defaultUrl;
  }

  private async forwardUpsert(session: WhatsAppSession, event: BaileysEventMap['messages.upsert']): Promise<void> {
    const { config } = this.options;
    const filter = { upsertType: event.type, forwardGroups: config.forwardGroups, forwardHistory: config.forwardHistory };
    const messages: JsonRecord[] = [];

    for (const message of event.messages) {
      const reason = skipReason(message, filter);
      if (reason) {
        this.logger.debug({ instanceId: session.id, messageId: message.key?.id, reason }, 'mensagem não encaminhada');
        continue;
      }
      const serialized = serializeMessage(message);
      const key = serialized.key && typeof serialized.key === 'object' && !Array.isArray(serialized.key) ? serialized.key : null;
      const unresolved = await rewriteLidAddressing(key, (lid) => session.resolvePnForLid(lid));
      if (unresolved.length > 0) {
        this.logger.warn({ instanceId: session.id, messageId: message.key?.id, lids: unresolved }, 'LID sem telefone conhecido');
      }
      messages.push(serialized);
    }

    if (messages.length === 0) return;
    const { chunks, dropped } = chunkMessages(messages);
    for (const message of dropped) {
      const key = message.key as JsonRecord | undefined;
      this.logger.error({ instanceId: session.id, messageId: key?.id }, 'mensagem grande demais para o webhook: descartada');
    }

    const url = this.webhookUrlFor(session.meta);
    for (const chunk of chunks) {
      this.options.webhook.enqueue(
        {
          event: 'WHATSAPP_MESSAGES_UPSERT',
          instanceId: session.meta.id,
          tenantId: session.meta.tenantId,
          payload: { type: event.type, messages: chunk, timestamp: this.options.now?.() ?? Date.now() },
        },
        url,
      );
    }
  }

  private async forwardUpdates(session: WhatsAppSession, updates: WAMessageUpdate[]): Promise<void> {
    const acks: JsonRecord[] = [];
    const nowSeconds = Math.floor((this.options.now?.() ?? Date.now()) / 1000);

    for (const entry of updates) {
      const key = entry.key;
      if (!key?.fromMe || !key.id) continue;
      // 463 = NACK do servidor (conta restrita / sem tctoken): vai como FAILED + `error`, e nunca é reenviado.
      const ackError = reachoutAckErrorOf(entry.update);
      const status = mapAckStatus(entry.update?.status) ?? (ackError ? 'FAILED' : null);
      if (!status) continue;
      const remoteJid = key.remoteJid ?? null;
      if (isIgnoredChat(remoteJid) || (isGroupJid(remoteJid) && !this.options.config.forwardGroups)) continue;

      const ackKey: JsonRecord = { id: key.id, remoteJid, fromMe: true };
      if (key.remoteJidAlt) ackKey.remoteJidAlt = key.remoteJidAlt;
      if (key.participant) ackKey.participant = key.participant;
      if (key.participantAlt) ackKey.participantAlt = key.participantAlt;
      await rewriteLidAddressing(ackKey, (lid) => session.resolvePnForLid(lid));

      const update: JsonRecord = { status, messageTimestamp: nowSeconds };
      if (ackError) {
        update.error = ackError.error;
        update.errorText = ackError.errorText;
      }
      acks.push({ key: ackKey, update });
    }

    if (acks.length === 0) return;
    session.touch();
    const url = this.webhookUrlFor(session.meta);
    for (let index = 0; index < acks.length; index += ACK_CHUNK_SIZE) {
      this.options.webhook.enqueue(
        {
          event: 'WHATSAPP_MESSAGES_UPDATE',
          instanceId: session.meta.id,
          tenantId: session.meta.tenantId,
          payload: { raw: { updates: acks.slice(index, index + ACK_CHUNK_SIZE) } },
        },
        url,
      );
    }
  }
}

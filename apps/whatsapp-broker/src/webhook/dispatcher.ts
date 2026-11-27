import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import type { Logger } from 'pino';

import { signWebhookBody } from './sign.js';

export type WebhookEvent = {
  event: 'WHATSAPP_MESSAGES_UPSERT' | 'WHATSAPP_MESSAGES_UPDATE' | 'WHATSAPP_INSTANCE_STATE';
  instanceId: string;
  tenantId: string;
  payload: Record<string, unknown>;
};

export type RetryPolicy = {
  /** Total de tentativas, contando a primeira. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

/**
 * 10 tentativas: 1+2+4+8+16+32+60+60+60 s ≈ 4 min de janela. Mensagens recebidas já foram confirmadas ao WhatsApp
 * pelo Baileys: desistir cedo (uma janela de ~1 min) perderia tudo o que chegasse durante um deploy/restart da API.
 * O custo é o bloqueio da fila da instância nesse intervalo (a ordem é preservada).
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 10, baseDelayMs: 1_000, maxDelayMs: 60_000 };

/** Atraso antes da tentativa `attempt + 1` (attempt começa em 1): exponencial com jitter de até 20%. */
export const computeBackoffMs = (
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  random: () => number = Math.random,
): number => {
  const exponential = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(policy.maxDelayMs, exponential);
  return Math.round(Math.min(policy.maxDelayMs, capped * (1 + random() * 0.2)));
};

/** Rede, 408, 429 e 5xx são transitórios; os demais 4xx (401 chave/assinatura, 403 instância desconhecida) não. */
export const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const parseRetryAfterMs = (header: string | null): number | null => {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
};

export type DeliveryTarget = { url: string | null };

export type WebhookDispatcherOptions = {
  apiKey: string;
  hmacSecret: string | null;
  logger: Logger;
  retry?: RetryPolicy;
  timeoutMs?: number;
  maxQueuePerInstance?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

/** O corpo é serializado (e portanto assinado) uma vez só: o que vai para o spool é exatamente o que seria enviado. */
export type QueueItem = { body: string; url: string; instanceId: string; eventType: string };

/** `current` = evento em entrega (fora de `items`, para o descarte por fila cheia nunca pegar o que está no ar). */
type InstanceQueue = { items: QueueItem[]; current: QueueItem | null; running: Promise<void> | null };

const SPOOL_VERSION = 1;

const isQueueItem = (value: unknown): value is QueueItem => {
  const record = value as Partial<QueueItem> | null;
  return Boolean(
    record &&
      typeof record.body === 'string' &&
      typeof record.url === 'string' &&
      typeof record.instanceId === 'string' &&
      typeof record.eventType === 'string',
  );
};

/**
 * Entrega eventos ao webhook da API. Uma fila por instância (ordem preservada), um POST por evento,
 * com retry exponencial em falhas transitórias. O corpo é serializado uma vez e assinado byte a byte.
 */
export class WebhookDispatcher {
  private readonly queues = new Map<string, InstanceQueue>();
  private readonly retry: RetryPolicy;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private closed = false;

  constructor(private readonly options: WebhookDispatcherOptions) {
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
    this.random = options.random ?? Math.random;
  }

  enqueue(event: WebhookEvent, url: string | null): void {
    const logger = this.options.logger;
    if (!url) {
      logger.warn(
        { instanceId: event.instanceId, event: event.event },
        'webhook sem URL (instância sem webhookUrl e BROKER_WEBHOOK_URL vazio): evento descartado',
      );
      return;
    }
    if (this.closed) {
      logger.warn({ instanceId: event.instanceId, event: event.event }, 'broker encerrando: evento descartado');
      return;
    }

    this.push({ body: JSON.stringify(event), url, instanceId: event.instanceId, eventType: event.event });
  }

  private push(item: QueueItem): void {
    const queue = this.queues.get(item.instanceId) ?? { items: [], current: null, running: null };
    this.queues.set(item.instanceId, queue);

    const maxQueue = this.options.maxQueuePerInstance ?? 1_000;
    if (queue.items.length >= maxQueue) {
      const dropped = queue.items.shift();
      this.options.logger.error(
        { instanceId: item.instanceId, droppedEvent: dropped?.eventType, maxQueue },
        'fila de webhook cheia: evento mais antigo descartado',
      );
    }

    queue.items.push(item);
    if (!queue.running) {
      this.startDrain(item.instanceId, queue);
    }
  }

  /** Eventos ainda não confirmados pela API, na ordem de entrega (o que está no ar primeiro). */
  snapshot(): QueueItem[] {
    const items: QueueItem[] = [];
    for (const queue of this.queues.values()) {
      if (queue.current) items.push(queue.current);
      items.push(...queue.items);
    }
    return items;
  }

  /**
   * Encerramento: grava os eventos não entregues em `file` (escrita atômica e síncrona — serve também na saída
   * forçada) e para de aceitar eventos. Entrega "pelo menos uma vez": o evento que estava no ar pode ter chegado à
   * API e ser reenviado no próximo boot (a API deduplica mensagens e acks pelo id do WhatsApp).
   */
  spoolTo(file: string): number {
    this.closed = true;
    const items = this.snapshot();
    if (items.length === 0) {
      rmSync(file, { force: true });
      return 0;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: SPOOL_VERSION, items }), { mode: 0o600 });
    renameSync(tmp, file);
    return items.length;
  }

  /** Boot: devolve à fila (antes de qualquer evento novo) o que o encerramento anterior gravou, e apaga o arquivo. */
  restoreFrom(file: string): number {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    let items: QueueItem[] = [];
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; items?: unknown };
      if (parsed.version !== SPOOL_VERSION || !Array.isArray(parsed.items)) throw new Error('formato desconhecido');
      items = parsed.items.filter(isQueueItem);
    } catch (error) {
      const quarantine = `${file}.corrupt-${Date.now()}`;
      renameSync(file, quarantine);
      this.options.logger.error({ error, quarantine }, 'spool de webhooks ilegível: movido para quarentena');
      return 0;
    }
    rmSync(file, { force: true });
    for (const item of items) this.push(item);
    if (items.length > 0) this.options.logger.info({ count: items.length }, 'webhooks pendentes do encerramento anterior reenfileirados');
    return items.length;
  }

  private startDrain(instanceId: string, queue: InstanceQueue): void {
    queue.running = this.drain(queue).finally(() => {
      queue.running = null;
      if (queue.items.length > 0 && !this.closed) {
        // Evento enfileirado entre o fim do laço e este finally: continua drenando.
        this.startDrain(instanceId, queue);
      } else if (this.queues.get(instanceId) === queue) {
        this.queues.delete(instanceId);
      }
    });
  }

  /** Quantidade de eventos ainda não entregues (útil para testes e para o desligamento). */
  pending(): number {
    let total = 0;
    for (const queue of this.queues.values()) total += queue.items.length + (queue.current ? 1 : 0);
    return total;
  }

  /** Espera as filas esvaziarem por até `timeoutMs`; depois disso desiste (eventos restantes são perdidos). */
  async flush(timeoutMs: number): Promise<boolean> {
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      while (!timedOut) {
        const running = [...this.queues.values()].map((queue) => queue.running).filter(Boolean) as Promise<void>[];
        if (running.length === 0) return true;
        await Promise.race([Promise.all(running), timeout]);
      }
      return this.pending() === 0;
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.closed = true;
  }

  private async drain(queue: InstanceQueue): Promise<void> {
    while (!this.closed && queue.items.length > 0) {
      const item = queue.items.shift()!;
      queue.current = item;
      try {
        await this.deliver(item);
      } finally {
        // Depois do spool o processo está saindo: o item continua registrado como pendente.
        if (!this.closed) queue.current = null;
      }
    }
  }

  private async deliver(item: QueueItem): Promise<void> {
    const logger = this.options.logger.child({ instanceId: item.instanceId, event: item.eventType });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-api-key': this.options.apiKey,
      'user-agent': 'leadengine-whatsapp-broker',
    };
    if (this.options.hmacSecret) {
      headers['x-webhook-signature'] = signWebhookBody(this.options.hmacSecret, item.body);
    }

    for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt += 1) {
      let retryAfterMs: number | null = null;
      let reason: string;
      try {
        const response = await this.fetchImpl(item.url, {
          method: 'POST',
          headers,
          body: item.body,
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
        });
        // Descarta o corpo para liberar a conexão.
        await response.arrayBuffer().catch(() => undefined);

        if (response.ok) {
          logger.debug({ status: response.status, attempt }, 'webhook entregue');
          return;
        }
        if (!isRetryableStatus(response.status)) {
          logger.error(
            { status: response.status, attempt },
            response.status === 401
              ? 'webhook rejeitado (401): confira BROKER_WEBHOOK_API_KEY/BROKER_WEBHOOK_HMAC_SECRET contra a API'
              : response.status === 403
                ? 'webhook rejeitado (403): a API não reconhece esta instância/tenant'
                : 'webhook rejeitado com erro não recuperável',
          );
          return;
        }
        reason = `HTTP ${response.status}`;
        retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      } catch (error) {
        reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }

      if (attempt >= this.retry.maxAttempts) {
        logger.error({ attempt, reason }, 'webhook não entregue após todas as tentativas: evento descartado');
        return;
      }

      const backoff = computeBackoffMs(attempt, this.retry, this.random);
      const delay = Math.min(this.retry.maxDelayMs, Math.max(backoff, retryAfterMs ?? 0));
      logger.warn({ attempt, reason, retryInMs: delay }, 'falha ao entregar webhook; nova tentativa agendada');
      await this.sleep(delay);
    }
  }
}

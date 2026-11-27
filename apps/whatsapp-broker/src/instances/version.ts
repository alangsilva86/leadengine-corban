import { DEFAULT_CONNECTION_CONFIG, fetchLatestBaileysVersion, fetchLatestWaWebVersion, type WAVersion } from 'baileys';
import type { Logger } from 'pino';

export type VersionSource = 'env' | 'web.whatsapp.com' | 'baileys-master' | 'bundled';

type FetchResult = { version: WAVersion; isLatest: boolean; error?: unknown };

export type VersionResolverOptions = {
  logger: Logger;
  /** BROKER_WA_VERSION: quando informado, é usado sempre e nada é buscado. */
  override?: WAVersion | null;
  timeoutMs?: number;
  /** Validade da versão descoberta (default 6h); a embutida é retentada após `fallbackTtlMs`. */
  ttlMs?: number;
  fallbackTtlMs?: number;
  fetchWaWeb?: (options: RequestInit) => Promise<FetchResult>;
  fetchBaileys?: () => Promise<FetchResult>;
  bundled?: WAVersion;
  now?: () => number;
};

const withTimeout = async <T>(task: Promise<T>, timeoutMs: number): Promise<T | null> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Versão do WhatsApp Web anunciada pelo socket. Versão velha é causa comum de "Connection Failure" no login,
 * e a embutida no Baileys 7.0.0-rc14 está parada desde julho/2026. Ordem: BROKER_WA_VERSION →
 * web.whatsapp.com/sw.js (fetchLatestWaWebVersion) → master do Baileys (fetchLatestBaileysVersion) → embutida.
 */
export const createVersionResolver = (options: VersionResolverOptions) => {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const now = options.now ?? Date.now;
  const fetchWaWeb = options.fetchWaWeb ?? ((init: RequestInit) => fetchLatestWaWebVersion(init));
  const fetchBaileys = options.fetchBaileys ?? (() => fetchLatestBaileysVersion());
  const bundled = options.bundled ?? DEFAULT_CONNECTION_CONFIG.version;
  let cached: { version: WAVersion; source: VersionSource; expiresAt: number } | null = null;

  const remember = (version: WAVersion, source: VersionSource, ttl: number): WAVersion => {
    const changed = !cached || cached.source !== source || cached.version.join('.') !== version.join('.');
    cached = { version, source, expiresAt: now() + ttl };
    if (changed) {
      const log = source === 'bundled' ? options.logger.warn.bind(options.logger) : options.logger.info.bind(options.logger);
      log({ version: version.join('.'), source }, 'versão do WhatsApp Web definida');
    }
    return version;
  };

  return async (): Promise<WAVersion> => {
    if (options.override) {
      return cached ? cached.version : remember(options.override, 'env', Number.POSITIVE_INFINITY);
    }
    if (cached && cached.expiresAt > now()) return cached.version;

    const fromWeb = await withTimeout(fetchWaWeb({ signal: AbortSignal.timeout(timeoutMs) }), timeoutMs + 500);
    if (fromWeb?.isLatest && !fromWeb.error) {
      return remember(fromWeb.version, 'web.whatsapp.com', options.ttlMs ?? 6 * 60 * 60 * 1000);
    }

    const fromBaileys = await withTimeout(fetchBaileys(), timeoutMs);
    if (fromBaileys?.isLatest && !fromBaileys.error) {
      return remember(fromBaileys.version, 'baileys-master', options.ttlMs ?? 6 * 60 * 60 * 1000);
    }

    return remember(bundled, 'bundled', options.fallbackTtlMs ?? 5 * 60 * 1000);
  };
};

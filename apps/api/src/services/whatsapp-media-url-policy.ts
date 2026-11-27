import { isIP } from 'node:net';
import { DomainError } from '@ticketz/core';

import { HandledError } from '../utils/http-validation';

/**
 * Proteção contra SSRF no envio de mídia por URL (docs/whatsapp-broker-contracts.md, "Mídia por URL").
 *
 * O broker baixa `mediaUrl` de dentro da rede interna; sem esta checagem um cliente da API poderia fazê-lo buscar
 * qualquer endereço (metadados da nuvem, Redis, painéis internos). Antes de despachar, a API só aceita:
 *   * `https:` (`http:` apenas fora de produção);
 *   * sem usuário/senha na URL;
 *   * host na allowlist: o host do storage próprio da API (`S3_ENDPOINT`, de onde saem as URLs assinadas devolvidas por
 *     POST /api/whatsapp/uploads — o fluxo de anexos do Composer) + `WHATSAPP_MEDIA_ALLOWED_HOSTS` (vírgulas; aceita
 *     `host`, `host:porta`, URL completa e `*.dominio` para subdomínios);
 *   * nunca IP literal privado/loopback/link-local/reservado (fora de produção, só se o próprio IP estiver na allowlist,
 *     para o MinIO/Supabase local).
 * Recusa: HTTP 400 `MEDIA_URL_NOT_ALLOWED` com `details.reason` ∈ MEDIA_URL_REJECTION_REASONS. Mídia em base64 não
 * passa por aqui. O broker valida de novo do lado dele (defesa em profundidade), inclusive o IP resolvido pelo DNS.
 */

export const MEDIA_URL_REJECTION_REASONS = [
  'INVALID_URL',
  'PROTOCOL_NOT_ALLOWED',
  'CREDENTIALS_NOT_ALLOWED',
  'PRIVATE_ADDRESS',
  'HOST_NOT_ALLOWED',
] as const;

export type MediaUrlRejectionReason = (typeof MEDIA_URL_REJECTION_REASONS)[number];

const MESSAGES: Record<MediaUrlRejectionReason, string> = {
  INVALID_URL: 'A URL da mídia é inválida.',
  PROTOCOL_NOT_ALLOWED: 'A URL da mídia precisa usar HTTPS.',
  CREDENTIALS_NOT_ALLOWED: 'A URL da mídia não pode conter usuário ou senha.',
  PRIVATE_ADDRESS: 'A URL da mídia aponta para um endereço interno.',
  HOST_NOT_ALLOWED: 'A mídia precisa ser enviada pelo upload de anexos (origem não permitida).',
};

export class MediaUrlNotAllowedError extends DomainError {
  public readonly status = 400;
  public override readonly details: { reason: MediaUrlRejectionReason };

  constructor(reason: MediaUrlRejectionReason) {
    super(MESSAGES[reason], 'MEDIA_URL_NOT_ALLOWED', { reason });
    this.name = 'MediaUrlNotAllowedError';
    this.details = { reason };
  }
}

type HostRule = { hostname: string; port: string | null; wildcard: boolean };

const stripBrackets = (hostname: string): string => hostname.replace(/^\[|\]$/g, '').toLowerCase();

const parseHostRule = (raw: string): HostRule | null => {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  const wildcard = value.startsWith('*.');
  const candidate = wildcard ? value.slice(2) : value;
  try {
    const url = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
    if (!url.hostname) return null;
    return { hostname: stripBrackets(url.hostname), port: url.port || null, wildcard };
  } catch {
    return null;
  }
};

/** Hosts permitidos: storage próprio (`S3_ENDPOINT`) + `WHATSAPP_MEDIA_ALLOWED_HOSTS`. Lido a cada chamada (barato). */
export const resolveMediaAllowedHosts = (env: NodeJS.ProcessEnv = process.env): HostRule[] => {
  const entries = [env.S3_ENDPOINT ?? '', ...(env.WHATSAPP_MEDIA_ALLOWED_HOSTS ?? '').split(',')];
  return entries.map(parseHostRule).filter((rule): rule is HostRule => rule !== null);
};

const ipv4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;

const IPV4_BLOCKED_RANGES: Array<[string, number]> = [
  ['0.0.0.0', 8], // "esta rede"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (metadados da nuvem)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // documentação
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmark
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reservado + broadcast
];

const isBlockedIpv4 = (ip: string): boolean => {
  const value = ipv4ToInt(ip);
  return IPV4_BLOCKED_RANGES.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
};

/** Expande um IPv6 (já validado por `isIP`) para 8 grupos de 16 bits. */
const expandIpv6 = (ip: string): number[] => {
  let address = ip;
  // Sufixo IPv4 (::ffff:1.2.3.4) vira dois grupos.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (v4?.[1]) {
    const n = ipv4ToInt(v4[1]);
    address = address.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head = '', tail] = address.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail !== undefined && tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups = [...headGroups, ...Array(tail !== undefined ? missing : 0).fill('0'), ...tailGroups];
  return groups.map((group) => Number.parseInt(group || '0', 16));
};

const isBlockedIpv6 = (ip: string): boolean => {
  const groups = expandIpv6(ip);
  const [first = 0] = groups;
  // IPv4 mapeado/compatível (::ffff:a.b.c.d, ::a.b.c.d) e NAT64 (64:ff9b::/96): vale a regra do IPv4 embutido.
  const embeddedV4 = (): string => {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
  };
  const zeroPrefix = groups.slice(0, 5).every((group) => group === 0);
  if (zeroPrefix && (groups[5] === 0xffff || groups[5] === 0)) {
    return groups[5] === 0 && groups[6] === 0 && (groups[7] ?? 0) <= 1 ? true : isBlockedIpv4(embeddedV4());
  }
  if (first === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return isBlockedIpv4(embeddedV4());
  }
  // Só unicast global (2000::/3) é aceito; fora disso: ULA fc00::/7, link-local fe80::/10, multicast ff00::/8…
  if (first < 0x2000 || first > 0x3fff) return true;
  // Documentação 2001:db8::/32.
  return first === 0x2001 && groups[1] === 0x0db8;
};

/** IP literal interno (privado, loopback, link-local, reservado). Nomes não são resolvidos aqui (o broker resolve). */
export const isPrivateAddressLiteral = (hostname: string): boolean => {
  const host = stripBrackets(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const version = isIP(host);
  if (version === 4) return isBlockedIpv4(host);
  if (version === 6) return isBlockedIpv6(host);
  return false;
};

const matchesRule = (rule: HostRule, hostname: string, port: string): boolean => {
  if (rule.port && rule.port !== port) return false;
  return rule.wildcard ? hostname.endsWith(`.${rule.hostname}`) : hostname === rule.hostname;
};

export type MediaUrlCheck = { ok: true } | { ok: false; reason: MediaUrlRejectionReason };

export const checkOutboundMediaUrl = (rawUrl: string, env: NodeJS.ProcessEnv = process.env): MediaUrlCheck => {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'INVALID_URL' };
  }
  const production = env.NODE_ENV === 'production';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !production)) {
    return { ok: false, reason: 'PROTOCOL_NOT_ALLOWED' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'CREDENTIALS_NOT_ALLOWED' };
  }
  // O parser WHATWG já normaliza IPv4 em decimal/hex/octal (http://2130706433 → 127.0.0.1).
  const hostname = stripBrackets(url.hostname);
  if (!hostname) {
    return { ok: false, reason: 'INVALID_URL' };
  }
  const port = url.port;
  const allowed = resolveMediaAllowedHosts(env).some((rule) => matchesRule(rule, hostname, port));
  if (isPrivateAddressLiteral(hostname) && (production || !allowed)) {
    return { ok: false, reason: 'PRIVATE_ADDRESS' };
  }
  if (!allowed) {
    return { ok: false, reason: 'HOST_NOT_ALLOWED' };
  }
  return { ok: true };
};

/** Lança MEDIA_URL_NOT_ALLOWED (400) quando a URL não pode ser repassada ao broker. URL vazia/ausente passa. */
export const assertOutboundMediaUrlAllowed = (rawUrl: string | null | undefined, env: NodeJS.ProcessEnv = process.env): void => {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return;
  }
  const result = checkOutboundMediaUrl(rawUrl, env);
  if (!result.ok) {
    throw new MediaUrlNotAllowedError(result.reason);
  }
};

/* ------------------------------------------------------------------------------------------------
 * Recusas de mídia vindas do broker (send-media), todas ANTES de qualquer envio
 * ---------------------------------------------------------------------------------------------- */

/**
 * Status HTTP repassado ao cliente. São falhas definitivas (nada saiu para o WhatsApp): a mensagem fica FAILED, sem
 * nova tentativa, sem contar para o circuit breaker da instância e sem virar INVALID_TO/supressão.
 *   * MEDIA_URL_NOT_ALLOWED (400) — `details.reason` com os mesmos valores da API;
 *   * MEDIA_TOO_LARGE (413) — arquivo acima do limite do broker (100 MB);
 *   * MEDIA_FETCH_FAILED (424) — o broker não conseguiu baixar uma URL permitida; `details.reason` =
 *     DNS_LOOKUP_FAILED | NETWORK_ERROR | HTTP_STATUS | TOO_MANY_REDIRECTS | EMPTY_BODY | TIMEOUT.
 */
export const BROKER_MEDIA_ERROR_STATUS = {
  MEDIA_URL_NOT_ALLOWED: 400,
  MEDIA_TOO_LARGE: 413,
  MEDIA_FETCH_FAILED: 424,
} as const;

export type BrokerMediaErrorCode = keyof typeof BROKER_MEDIA_ERROR_STATUS;

const BROKER_MEDIA_MESSAGES: Record<BrokerMediaErrorCode, string> = {
  MEDIA_URL_NOT_ALLOWED: 'A origem da mídia não é permitida. Envie o arquivo pelo anexo.',
  MEDIA_TOO_LARGE: 'O arquivo é grande demais para o WhatsApp.',
  MEDIA_FETCH_FAILED: 'Não foi possível baixar a mídia para enviar. Anexe o arquivo de novo.',
};

type BrokerErrorLike = { code?: unknown; brokerCode?: unknown; details?: unknown; requestId?: unknown };

/** Código de recusa de mídia do broker, ou `null` (lê `brokerCode`/`code` de WhatsAppBrokerError/WhatsAppTransportError). */
export const readBrokerMediaErrorCode = (error: unknown): BrokerMediaErrorCode | null => {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as BrokerErrorLike;
  for (const value of [candidate.brokerCode, candidate.code]) {
    const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (code in BROKER_MEDIA_ERROR_STATUS) return code as BrokerMediaErrorCode;
  }
  return null;
};

/**
 * Converte a recusa de mídia do broker no erro devolvido ao cliente (`{ error: { code, message, details } }` pelo
 * errorHandler, com o status de BROKER_MEDIA_ERROR_STATUS); `null` para qualquer outro erro.
 */
export const toBrokerMediaRejection = (error: unknown): Error | null => {
  const code = readBrokerMediaErrorCode(error);
  if (!code) return null;
  const details = (error as BrokerErrorLike).details;
  const rawReason = details && typeof details === 'object' ? (details as Record<string, unknown>).reason : undefined;
  const reason = typeof rawReason === 'string' && rawReason.trim().length > 0 ? rawReason.trim() : null;
  const requestId = (error as BrokerErrorLike).requestId;
  return new HandledError({
    status: BROKER_MEDIA_ERROR_STATUS[code],
    code,
    message: code === 'MEDIA_URL_NOT_ALLOWED' && reason && reason in MESSAGES ? MESSAGES[reason as MediaUrlRejectionReason] : BROKER_MEDIA_MESSAGES[code],
    details: { reason, source: 'broker', brokerRequestId: typeof requestId === 'string' ? requestId : null },
  });
};

import { lookup as dnsLookup } from 'node:dns/promises';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

import { MediaTimeoutError, MediaTooLargeError } from './download.js';

/**
 * Mídia de envio (`send-media`, `media.url`). Antes o broker passava a URL ao Baileys, que fazia o GET de dentro da
 * rede do broker para qualquer destino (SSRF: metadata da nuvem, serviços internos, a própria API sem
 * autenticação…). Agora o broker baixa a mídia ele mesmo e entrega um Buffer ao Baileys:
 *
 * - `https:` sempre; `http:` só fora de produção (`NODE_ENV !== 'production'`);
 * - sem usuário/senha na URL;
 * - com `BROKER_MEDIA_ALLOWED_HOSTS`, só os hosts listados (mesmo formato de WHATSAPP_MEDIA_ALLOWED_HOSTS na API:
 *   `host`, `host:porta`, URL completa ou `*.dominio` para subdomínios);
 * - TODOS os endereços que o DNS devolve precisam ser públicos (nada de privado, loopback, link-local — inclusive
 *   169.254.169.254 —, CGNAT, ULA `fc00::/7`, multicast, reservados, nem IPv4 embutido em IPv6 apontando para eles).
 *   Única exceção, como na API: fora de produção, um host listado explicitamente (sem curinga) pode ser interno
 *   (MinIO/Supabase local);
 * - a conexão usa exatamente os endereços validados (lookup fixado): um DNS que muda a resposta entre a validação e
 *   o connect (DNS rebinding) não tem efeito;
 * - redirecionamentos (até 3) passam pela mesma validação, salto a salto;
 * - limite de tamanho e de tempo total.
 */

/** Motivo da recusa (vai em `reason` no `400 MEDIA_URL_NOT_ALLOWED`; mesmos valores da validação da API). */
export type MediaUrlRejection = 'PROTOCOL_NOT_ALLOWED' | 'CREDENTIALS_NOT_ALLOWED' | 'HOST_NOT_ALLOWED' | 'PRIVATE_ADDRESS';

export class MediaUrlNotAllowedError extends Error {
  constructor(
    readonly reason: MediaUrlRejection,
    message: string,
  ) {
    super(message);
    this.name = 'MediaUrlNotAllowedError';
  }
}

/** Falha ao baixar uma URL permitida (vai em `reason` no `424 MEDIA_FETCH_FAILED`, junto com `TIMEOUT`). */
export type MediaFetchFailure = 'DNS_LOOKUP_FAILED' | 'NETWORK_ERROR' | 'HTTP_STATUS' | 'TOO_MANY_REDIRECTS' | 'EMPTY_BODY';

export class MediaFetchError extends Error {
  constructor(
    readonly reason: MediaFetchFailure,
    message: string,
  ) {
    super(message);
    this.name = 'MediaFetchError';
  }
}

// ---------------------------------------------------------------------------------------------
// Endereços proibidos
// ---------------------------------------------------------------------------------------------

const BLOCKED_IPV4: [string, number, string][] = [
  ['0.0.0.0', 8, 'this-network'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'cgnat'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local'], // inclui 169.254.169.254 (metadata de AWS/GCP/Azure)
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'ietf-protocol'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, '6to4-relay'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'benchmark'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved'], // inclui 255.255.255.255
];

const BLOCKED_IPV6: [string, number, string][] = [
  ['::', 128, 'unspecified'],
  ['::1', 128, 'loopback'],
  ['::', 96, 'ipv4-compatible'],
  ['64:ff9b:1::', 48, 'nat64-local'],
  ['100::', 64, 'discard'],
  ['2001::', 32, 'teredo'],
  ['2001:db8::', 32, 'documentation'],
  ['fc00::', 7, 'unique-local'], // fd00::/8, inclui fd00:ec2::254 (metadata IPv6 da AWS)
  ['fe80::', 10, 'link-local'],
  ['fec0::', 10, 'site-local'],
  ['ff00::', 8, 'multicast'],
];

const BLOCKED: { list: BlockList; reason: string }[] = [
  ...BLOCKED_IPV4.map(([network, prefix, reason]) => ({ network, prefix, reason, type: 'ipv4' as const })),
  ...BLOCKED_IPV6.map(([network, prefix, reason]) => ({ network, prefix, reason, type: 'ipv6' as const })),
].map(({ network, prefix, reason, type }) => {
  const list = new BlockList();
  list.addSubnet(network, prefix, type);
  return { list, reason };
});

/** Grupos de 16 bits de um IPv6 já validado (aceita `::` e IPv4 no fim). */
const ipv6Groups = (address: string): number[] | null => {
  let value = address;
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    value = `${value.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  const groups = tail === null ? head : [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const numbers = groups.map((group) => Number.parseInt(group, 16));
  return numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? numbers : null;
};

const ipv4FromGroups = (high: number, low: number): string => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;

/**
 * Motivo pelo qual o endereço não pode ser destino de download (`null` = público, liberado). IPv4 embutido em IPv6
 * (`::ffff:a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) é avaliado pelo IPv4 de dentro.
 */
export const blockedAddressReason = (raw: string): string | null => {
  const address = raw.split('%')[0]!; // zona (`fe80::1%eth0`) não entra na BlockList
  const family = isIP(address);
  if (family === 0) return 'invalid-address';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  // A BlockList já casa `::ffff:a.b.c.d` (IPv4 mapeado) com as faixas IPv4.
  const blocked = BLOCKED.find(({ list }) => list.check(address, type));
  if (blocked) return blocked.reason;
  if (family === 6) {
    const groups = ipv6Groups(address);
    if (!groups) return 'invalid-address';
    let embedded: string | null = null;
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
      embedded = ipv4FromGroups(groups[6]!, groups[7]!);
    } else if (groups[0] === 0x2002) {
      embedded = ipv4FromGroups(groups[1]!, groups[2]!);
    }
    if (embedded) {
      const inner = blockedAddressReason(embedded);
      if (inner) return `${inner} (ipv4 embutido)`;
    }
  }
  return null;
};

// ---------------------------------------------------------------------------------------------
// Política de URL
// ---------------------------------------------------------------------------------------------

/** Host como comparado na allowlist: minúsculo, sem colchetes de IPv6 e sem o ponto final de FQDN. */
const normalizeHost = (hostname: string): string => hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

export type MediaHostRule = { hostname: string; port: string | null; wildcard: boolean };

/**
 * Uma entrada de BROKER_MEDIA_ALLOWED_HOSTS: `cdn.exemplo.com`, `cdn.exemplo.com:9000`, `https://cdn.exemplo.com/x`
 * ou `*.exemplo.com` (qualquer subdomínio, não o próprio domínio). `null` = entrada inválida.
 */
export const parseMediaHostRule = (raw: string): MediaHostRule | null => {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  const wildcard = value.startsWith('*.');
  const candidate = wildcard ? value.slice(2) : value;
  try {
    const url = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
    const hostname = normalizeHost(url.hostname);
    if (!hostname || url.username || url.password) return null;
    return { hostname, port: url.port || null, wildcard };
  } catch {
    return null;
  }
};

const matchingRule = (rules: readonly MediaHostRule[], url: URL): MediaHostRule | undefined => {
  const host = normalizeHost(url.hostname);
  return rules.find(
    (rule) =>
      (!rule.port || rule.port === url.port) &&
      (rule.wildcard ? host.endsWith(`.${rule.hostname}`) : host === rule.hostname),
  );
};

export type OutboundMediaPolicy = {
  /** `http:` permitido (só fora de produção). */
  allowHttp: boolean;
  /** BROKER_MEDIA_ALLOWED_HOSTS (entradas já validadas por parseMediaHostRule); `null` = qualquer host público. */
  allowedHosts: readonly string[] | null;
};

const rulesOf = (policy: OutboundMediaPolicy): MediaHostRule[] | null =>
  policy.allowedHosts
    ? policy.allowedHosts.map(parseMediaHostRule).filter((rule): rule is MediaHostRule => rule !== null)
    : null;

/**
 * Validação sem rede (protocolo, credenciais, allowlist). Lança MediaUrlNotAllowedError. Devolve `true` quando um IP
 * interno é aceitável para este host (fora de produção e host listado sem curinga).
 */
export const assertMediaUrlAllowed = (url: URL, policy: OutboundMediaPolicy): boolean => {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && policy.allowHttp)) {
    throw new MediaUrlNotAllowedError(
      'PROTOCOL_NOT_ALLOWED',
      policy.allowHttp ? 'media.url precisa usar http ou https' : 'media.url precisa usar https em produção',
    );
  }
  if (url.username || url.password) {
    throw new MediaUrlNotAllowedError('CREDENTIALS_NOT_ALLOWED', 'media.url não pode ter usuário/senha');
  }
  const rules = rulesOf(policy);
  if (!rules) return false;
  const rule = matchingRule(rules, url);
  if (!rule) {
    throw new MediaUrlNotAllowedError('HOST_NOT_ALLOWED', 'Host de media.url fora de BROKER_MEDIA_ALLOWED_HOSTS');
  }
  // `allowHttp` = fora de produção.
  return policy.allowHttp && !rule.wildcard;
};

// ---------------------------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------------------------

export type ResolvedAddress = { address: string; family: number };
export type ResolveHost = (hostname: string) => Promise<ResolvedAddress[]>;

export type OutboundMedia = { buffer: Buffer; contentType: string | null };
export type OutboundMediaFetcher = (url: URL) => Promise<OutboundMedia>;

export type OutboundMediaFetcherOptions = OutboundMediaPolicy & {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** DNS (padrão: `dns.lookup` com todos os endereços). Chamado uma vez por salto. */
  resolveHost?: ResolveHost;
  /** Só para testes (servidor local em 127.0.0.1). */
  checkAddress?: (address: string) => string | null;
};

/** Teto do WhatsApp para documentos no Baileys; vídeos/imagens são bem menores. */
export const MAX_OUTBOUND_MEDIA_BYTES = 100 * 1024 * 1024;
export const OUTBOUND_MEDIA_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const defaultResolveHost: ResolveHost = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** `lookup` que devolve só os endereços já validados — o socket nunca consulta o DNS de novo. */
const pinnedLookup = (addresses: ResolvedAddress[]): LookupFunction =>
  ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  }) as unknown as LookupFunction;

export const createOutboundMediaFetcher = (options: OutboundMediaFetcherOptions): OutboundMediaFetcher => {
  const maxBytes = options.maxBytes ?? MAX_OUTBOUND_MEDIA_BYTES;
  const timeoutMs = options.timeoutMs ?? OUTBOUND_MEDIA_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const checkAddress = options.checkAddress ?? blockedAddressReason;

  /** Endereços validados do host (IP literal não passa pelo DNS: o Node conecta direto nele). */
  const resolveAllowed = async (url: URL, allowInternal: boolean): Promise<ResolvedAddress[]> => {
    const host = normalizeHost(url.hostname);
    const literal = isIP(host);
    let addresses: ResolvedAddress[];
    if (literal) {
      addresses = [{ address: host, family: literal }];
    } else {
      try {
        addresses = await resolveHost(host);
      } catch {
        throw new MediaFetchError('DNS_LOOKUP_FAILED', 'Não foi possível resolver o host de media.url');
      }
      if (addresses.length === 0) throw new MediaFetchError('DNS_LOOKUP_FAILED', 'Host de media.url sem endereço');
    }
    if (allowInternal) return addresses;
    for (const { address } of addresses) {
      if (checkAddress(address)) {
        throw new MediaUrlNotAllowedError('PRIVATE_ADDRESS', 'media.url aponta para um endereço de rede interno ou reservado');
      }
    }
    return addresses;
  };

  const request = (url: URL, addresses: ResolvedAddress[], signal: AbortSignal): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      const client = url.protocol === 'https:' ? https : http;
      const req = client.request(
        {
          method: 'GET',
          protocol: url.protocol,
          hostname: normalizeHost(url.hostname),
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          headers: { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'leadengine-whatsapp-broker' },
          // Sem pool: uma conexão reaproveitada não passaria pelo lookup fixado deste salto.
          agent: false,
          lookup: pinnedLookup(addresses),
          signal,
        },
        resolve,
      );
      req.on('error', reject);
      req.end();
    });

  return async (initialUrl: URL): Promise<OutboundMedia> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    // O DNS (getaddrinfo) não aceita cancelamento: a consulta corre contra o mesmo prazo.
    const deadline = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new MediaTimeoutError(timeoutMs)), { once: true });
    });
    deadline.catch(() => undefined);

    let response: IncomingMessage | null = null;
    try {
      let url = initialUrl;
      for (let hop = 0; ; hop += 1) {
        const allowInternal = assertMediaUrlAllowed(url, options);
        const addresses = await Promise.race([resolveAllowed(url, allowInternal), deadline]);
        try {
          response = await request(url, addresses, controller.signal);
        } catch (error) {
          if (timedOut) throw new MediaTimeoutError(timeoutMs);
          throw new MediaFetchError('NETWORK_ERROR', `Falha de rede ao baixar media.url: ${(error as Error).message}`);
        }
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (REDIRECT_STATUSES.has(status) && location) {
          response.resume();
          response = null;
          if (hop >= maxRedirects) throw new MediaFetchError('TOO_MANY_REDIRECTS', 'media.url redirecionou vezes demais');
          url = new URL(location, url);
          continue;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          throw new MediaFetchError('HTTP_STATUS', `O servidor de media.url respondeu HTTP ${status}`);
        }
        break;
      }

      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) throw new MediaTooLargeError(maxBytes);

      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of response) {
          const buffer = chunk as Buffer;
          total += buffer.length;
          if (total > maxBytes) throw new MediaTooLargeError(maxBytes);
          chunks.push(buffer);
        }
      } catch (error) {
        if (error instanceof MediaTooLargeError) throw error;
        if (timedOut) throw new MediaTimeoutError(timeoutMs);
        throw new MediaFetchError('NETWORK_ERROR', `Download de media.url interrompido: ${(error as Error).message}`);
      }
      if (total === 0) throw new MediaFetchError('EMPTY_BODY', 'media.url respondeu sem conteúdo');
      const contentType = response.headers['content-type'];
      return { buffer: Buffer.concat(chunks, total), contentType: typeof contentType === 'string' ? contentType : null };
    } finally {
      clearTimeout(timer);
      response?.destroy();
    }
  };
};

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigError, loadConfig } from '../src/config.js';
import { MediaTimeoutError, MediaTooLargeError } from '../src/media/download.js';
import {
  assertMediaUrlAllowed,
  blockedAddressReason,
  createOutboundMediaFetcher,
  MediaFetchError,
  MediaUrlNotAllowedError,
  type ResolveHost,
} from '../src/media/outbound.js';

describe('blockedAddressReason', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // metadata AWS/GCP/Azure
    '100.64.0.1', // CGNAT (inclui 100.100.100.200, metadata da Alibaba)
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fd00::1',
    'fd00:ec2::254', // metadata IPv6 da AWS
    'fc12::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::a00:1', // NAT64 apontando para 10.0.0.1
    '2002:a9fe:a9fe::1', // 6to4 de 169.254.169.254
    '2001:db8::1',
  ])('recusa %s', (address) => {
    expect(blockedAddressReason(address)).not.toBeNull();
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '64:ff9b::808:808', '::ffff:8.8.8.8'])(
    'libera %s',
    (address) => {
      expect(blockedAddressReason(address)).toBeNull();
    },
  );
});

describe('política de media.url', () => {
  const reasonOf = (url: string, policy: Parameters<typeof assertMediaUrlAllowed>[1]) => {
    try {
      assertMediaUrlAllowed(new URL(url), policy);
      return null;
    } catch (error) {
      return (error as MediaUrlNotAllowedError).reason;
    }
  };

  it('http só fora de produção; sem credenciais; allowlist com curinga', () => {
    const dev = { allowHttp: true, allowedHosts: null };
    const prod = { allowHttp: false, allowedHosts: null };
    expect(reasonOf('http://cdn.example.com/a.jpg', dev)).toBeNull();
    expect(reasonOf('http://cdn.example.com/a.jpg', prod)).toBe('PROTOCOL_NOT_ALLOWED');
    expect(reasonOf('https://cdn.example.com/a.jpg', prod)).toBeNull();
    expect(reasonOf('ftp://cdn.example.com/a.jpg', dev)).toBe('PROTOCOL_NOT_ALLOWED');
    expect(reasonOf('https://user:pass@cdn.example.com/a.jpg', prod)).toBe('CREDENTIALS_NOT_ALLOWED');

    const allow = { allowHttp: false, allowedHosts: ['cdn.example.com', '*.supabase.co'] };
    expect(reasonOf('https://cdn.example.com/a.jpg', allow)).toBeNull();
    expect(reasonOf('https://CDN.example.com./a.jpg', allow)).toBeNull();
    expect(reasonOf('https://proj.supabase.co/storage/v1/x', allow)).toBeNull();
    expect(reasonOf('https://supabase.co/x', allow)).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://evil-supabase.co/x', allow)).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://cdn.example.com.evil.net/a.jpg', allow)).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://a.b.supabase.co/x', allow)).toBeNull();

    // Mesmo formato da API: host:porta e URL completa.
    const ports = { allowHttp: false, allowedHosts: ['minio.example.com:9000', 'https://files.example.com/bucket'] };
    expect(reasonOf('https://minio.example.com:9000/a.jpg', ports)).toBeNull();
    expect(reasonOf('https://minio.example.com/a.jpg', ports)).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://files.example.com/outro/a.jpg', ports)).toBeNull();
  });

  it('fora de produção, host listado sem curinga pode ser interno (MinIO local); em produção nunca', async () => {
    const resolveHost = async () => [{ address: '172.18.0.5', family: 4 }];
    const dev = createOutboundMediaFetcher({ allowHttp: true, allowedHosts: ['minio:9000'], resolveHost, timeoutMs: 200 });
    const devError = await dev(new URL('http://minio:9000/a.jpg')).catch((error: unknown) => error);
    expect(devError).not.toBeInstanceOf(MediaUrlNotAllowedError); // passou da política; falha só na conexão
    const wildcard = createOutboundMediaFetcher({ allowHttp: true, allowedHosts: ['*.internal'], resolveHost });
    expect(((await wildcard(new URL('http://a.internal/x')).catch((e: unknown) => e)) as MediaUrlNotAllowedError).reason).toBe(
      'PRIVATE_ADDRESS',
    );
    const prod = createOutboundMediaFetcher({ allowHttp: false, allowedHosts: ['minio:9000'], resolveHost });
    expect(((await prod(new URL('https://minio:9000/a.jpg')).catch((e: unknown) => e)) as MediaUrlNotAllowedError).reason).toBe(
      'PRIVATE_ADDRESS',
    );
  });

  it('BROKER_MEDIA_ALLOWED_HOSTS: lista normalizada; entrada inválida impede o boot', () => {
    const base = { BROKER_API_KEY: 'k' };
    expect(loadConfig(base).media).toEqual({ allowHttp: true, allowedHosts: null });
    expect(loadConfig({ ...base, BROKER_MEDIA_ALLOWED_HOSTS: ' CDN.Example.com , *.supabase.co,, ' }).media.allowedHosts).toEqual([
      'cdn.example.com',
      '*.supabase.co',
    ]);
    expect(loadConfig({ ...base, NODE_ENV: 'production', BROKER_WEBHOOK_HMAC_SECRET: 's' }).media.allowHttp).toBe(false);
    expect(loadConfig({ ...base, BROKER_MEDIA_ALLOWED_HOSTS: 'https://cdn.example.com/x,minio:9000' }).media.allowedHosts).toEqual([
      'https://cdn.example.com/x',
      'minio:9000',
    ]);
    expect(() => loadConfig({ ...base, BROKER_MEDIA_ALLOWED_HOSTS: 'cdn example.com' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, BROKER_MEDIA_ALLOWED_HOSTS: 'https://user:pw@cdn.example.com' })).toThrow(/BROKER_MEDIA_ALLOWED_HOSTS/);
  });
});

describe('createOutboundMediaFetcher (servidor local)', () => {
  let server: Server;
  let port: number;
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      switch (url.pathname) {
        case '/a.jpg':
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': JPEG.length });
          res.end(JPEG);
          return;
        case '/declared-big':
          res.writeHead(200, { 'content-length': 10_000 });
          res.end(Buffer.alloc(10_000));
          return;
        case '/chunked-big':
          res.writeHead(200);
          for (let index = 0; index < 10; index += 1) res.write(Buffer.alloc(1_000));
          res.end();
          return;
        case '/slow':
          res.writeHead(200);
          res.write('x');
          return; // nunca termina
        case '/redirect-internal':
          res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
          res.end();
          return;
        case '/redirect-ok':
          res.writeHead(301, { location: '/a.jpg' });
          res.end();
          return;
        case '/loop':
          res.writeHead(302, { location: '/loop' });
          res.end();
          return;
        default:
          res.writeHead(404);
          res.end('nope');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /** "media.test" resolve para o servidor local; a checagem real vale para todo o resto. */
  const localOnly = (address: string) => (address === '127.0.0.1' ? null : blockedAddressReason(address));
  const make = (overrides: Partial<Parameters<typeof createOutboundMediaFetcher>[0]> = {}) => {
    const resolveHost = vi.fn<ResolveHost>(async () => [{ address: '127.0.0.1', family: 4 }]);
    const fetcher = createOutboundMediaFetcher({
      allowHttp: true,
      allowedHosts: null,
      resolveHost,
      checkAddress: localOnly,
      maxBytes: 5_000,
      timeoutMs: 300,
      ...overrides,
    });
    return { fetcher, resolveHost };
  };
  const at = (pathname: string) => new URL(`http://media.test:${port}${pathname}`);

  it('baixa a mídia num Buffer, com o Content-Type', async () => {
    const { fetcher } = make();
    await expect(fetcher(at('/a.jpg'))).resolves.toEqual({ buffer: JPEG, contentType: 'image/jpeg' });
  });

  it('DNS rebinding: resolve uma vez por salto e conecta exatamente no endereço validado', async () => {
    const resolveHost = vi
      .fn<ResolveHost>()
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
      .mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
    const { fetcher } = make({ resolveHost });
    await expect(fetcher(at('/a.jpg'))).resolves.toMatchObject({ buffer: JPEG });
    expect(resolveHost).toHaveBeenCalledTimes(1);
  });

  it('qualquer endereço interno entre os resolvidos recusa, sem conectar', async () => {
    const { fetcher } = make({
      resolveHost: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: 'fd00::5', family: 6 },
      ],
      checkAddress: blockedAddressReason,
    });
    const error = await fetcher(at('/a.jpg')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaUrlNotAllowedError);
    expect((error as MediaUrlNotAllowedError).reason).toBe('PRIVATE_ADDRESS');
  });

  it('IP literal interno é recusado sem DNS', async () => {
    const { fetcher, resolveHost } = make({ checkAddress: blockedAddressReason });
    for (const url of ['http://127.0.0.1:9/x', 'http://169.254.169.254/latest/', 'http://[::1]/', 'http://0x7f.1/', 'http://[::ffff:10.0.0.1]/']) {
      const error = await fetcher(new URL(url)).catch((caught: unknown) => caught);
      expect((error as MediaUrlNotAllowedError).reason, url).toBe('PRIVATE_ADDRESS');
    }
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it('redirecionamento passa pela mesma validação (para dentro da rede é recusado)', async () => {
    const { fetcher } = make();
    await expect(fetcher(at('/redirect-ok'))).resolves.toMatchObject({ buffer: JPEG });
    const error = await fetcher(at('/redirect-internal')).catch((caught: unknown) => caught);
    expect((error as MediaUrlNotAllowedError).reason).toBe('PRIVATE_ADDRESS');
    const loop = await fetcher(at('/loop')).catch((caught: unknown) => caught);
    expect((loop as MediaFetchError).reason).toBe('TOO_MANY_REDIRECTS');
  });

  it('limite de tamanho (declarado ou contado), timeout e status HTTP', async () => {
    const { fetcher } = make();
    await expect(fetcher(at('/declared-big'))).rejects.toBeInstanceOf(MediaTooLargeError);
    await expect(fetcher(at('/chunked-big'))).rejects.toBeInstanceOf(MediaTooLargeError);
    await expect(fetcher(at('/slow'))).rejects.toBeInstanceOf(MediaTimeoutError);
    const missing = await fetcher(at('/missing')).catch((caught: unknown) => caught);
    expect((missing as MediaFetchError).reason).toBe('HTTP_STATUS');
  });

  it('DNS que falha ou não responde', async () => {
    const failing = make({ resolveHost: async () => Promise.reject(new Error('ENOTFOUND')) });
    expect(((await failing.fetcher(at('/a.jpg')).catch((e: unknown) => e)) as MediaFetchError).reason).toBe('DNS_LOOKUP_FAILED');
    const hanging = make({ resolveHost: () => new Promise(() => undefined) });
    await expect(hanging.fetcher(at('/a.jpg'))).rejects.toBeInstanceOf(MediaTimeoutError);
  });
});

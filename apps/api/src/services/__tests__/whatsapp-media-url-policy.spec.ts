import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { errorHandler } from '../../middleware/error-handler';
import { handleWhatsAppBrokerError, translateWhatsAppBrokerError, WhatsAppBrokerError } from '../whatsapp-broker-client';
import {
  assertOutboundMediaUrlAllowed,
  checkOutboundMediaUrl,
  isPrivateAddressLiteral,
  MEDIA_URL_REJECTION_REASONS,
  MediaUrlNotAllowedError,
  toBrokerMediaRejection,
} from '../whatsapp-media-url-policy';

const PROD = {
  NODE_ENV: 'production',
  S3_ENDPOINT: 'https://abcd.supabase.co/storage/v1/s3',
  WHATSAPP_MEDIA_ALLOWED_HOSTS: 'cdn.acme.com.br, *.media.acme.com, files.acme.com:8443',
} as NodeJS.ProcessEnv;
const DEV = { ...PROD, NODE_ENV: 'development' } as NodeJS.ProcessEnv;

const reasonOf = (url: string, env = PROD) => {
  const result = checkOutboundMediaUrl(url, env);
  return result.ok ? 'OK' : result.reason;
};

describe('mediaUrl do envio (SSRF)', () => {
  it('aceita as URLs assinadas do storage próprio (fluxo de anexos do Composer) e os hosts da allowlist', () => {
    expect(reasonOf('https://abcd.supabase.co/storage/v1/s3/bucket/whatsapp/t/i/c/m.jpg?X-Amz-Signature=abc')).toBe('OK');
    expect(reasonOf('https://ABCD.supabase.co/storage/v1/s3/bucket/x.pdf')).toBe('OK');
    expect(reasonOf('https://cdn.acme.com.br/a.png')).toBe('OK');
    expect(reasonOf('https://img.media.acme.com/a.png')).toBe('OK');
    expect(reasonOf('https://files.acme.com:8443/a.png')).toBe('OK');
  });

  it('recusa host fora da allowlist (inclusive o domínio "pai" de um curinga e porta diferente)', () => {
    expect(reasonOf('https://evil.example.com/a.png')).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://media.acme.com/a.png')).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://abcd.supabase.co.evil.com/a.png')).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://files.acme.com/a.png')).toBe('HOST_NOT_ALLOWED');
    expect(reasonOf('https://abcd.supabase.co/a.png', { NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe('HOST_NOT_ALLOWED');
  });

  it('só https em produção; http só fora de produção; nada de file:, data:, gopher:', () => {
    expect(reasonOf('http://cdn.acme.com.br/a.png')).toBe('PROTOCOL_NOT_ALLOWED');
    expect(reasonOf('http://cdn.acme.com.br/a.png', DEV)).toBe('OK');
    for (const url of ['file:///etc/passwd', 'data:image/png;base64,AAAA', 'gopher://cdn.acme.com.br/', 'ftp://cdn.acme.com.br/a']) {
      expect(reasonOf(url, DEV)).toBe('PROTOCOL_NOT_ALLOWED');
    }
  });

  it('recusa credenciais na URL e URL inválida', () => {
    expect(reasonOf('https://user:pass@cdn.acme.com.br/a.png')).toBe('CREDENTIALS_NOT_ALLOWED');
    expect(reasonOf('not a url')).toBe('INVALID_URL');
    expect(reasonOf('/relative/path.png')).toBe('INVALID_URL');
  });

  it('recusa IP literal privado/loopback/link-local em qualquer forma (decimal, hex, IPv6 mapeado)', () => {
    for (const url of [
      'https://127.0.0.1/a',
      'https://10.1.2.3/a',
      'https://172.20.0.5/a',
      'https://192.168.0.10/a',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/a',
      'https://0.0.0.0/a',
      'https://2130706433/a',
      'https://0x7f000001/a',
      'https://0177.0.0.1/a',
      'https://[::1]/a',
      'https://[::ffff:127.0.0.1]/a',
      'https://[::ffff:a9fe:a9fe]/a',
      'https://[fd00::1]/a',
      'https://[fe80::1]/a',
      'https://[64:ff9b::a9fe:a9fe]/a',
      'https://localhost/a',
      'https://api.localhost/a',
    ]) {
      expect(reasonOf(url)).toBe('PRIVATE_ADDRESS');
    }
    expect(isPrivateAddressLiteral('8.8.8.8')).toBe(false);
    expect(isPrivateAddressLiteral('2606:4700::1111')).toBe(false);
    expect(isPrivateAddressLiteral('[::ffff:8.8.8.8]')).toBe(false);
    expect(isPrivateAddressLiteral('cdn.acme.com.br')).toBe(false);
  });

  it('IP privado só passa fora de produção e quando o próprio IP está na allowlist (MinIO/Supabase local)', () => {
    const local = { NODE_ENV: 'development', S3_ENDPOINT: 'http://127.0.0.1:54321/storage/v1/s3' } as NodeJS.ProcessEnv;
    expect(reasonOf('http://127.0.0.1:54321/storage/v1/s3/bucket/a.png', local)).toBe('OK');
    expect(reasonOf('http://127.0.0.1:6379/', local)).toBe('PRIVATE_ADDRESS');
    expect(reasonOf('http://10.0.0.1/', local)).toBe('PRIVATE_ADDRESS');
    expect(reasonOf('https://127.0.0.1:54321/storage/v1/s3/bucket/a.png', { ...local, NODE_ENV: 'production' })).toBe('PRIVATE_ADDRESS');
  });

  it('URL ausente/vazia não é checada (texto, mídia em base64)', () => {
    expect(() => assertOutboundMediaUrlAllowed(undefined, PROD)).not.toThrow();
    expect(() => assertOutboundMediaUrlAllowed('  ', PROD)).not.toThrow();
    expect(() => assertOutboundMediaUrlAllowed('https://evil.example.com/a', PROD)).toThrow(MediaUrlNotAllowedError);
    expect(MEDIA_URL_REJECTION_REASONS).toEqual([
      'INVALID_URL',
      'PROTOCOL_NOT_ALLOWED',
      'CREDENTIALS_NOT_ALLOWED',
      'PRIVATE_ADDRESS',
      'HOST_NOT_ALLOWED',
    ]);
  });

  it('responde 400 MEDIA_URL_NOT_ALLOWED com details.reason', async () => {
    const app = express();
    app.get('/send', () => {
      throw new MediaUrlNotAllowedError('PRIVATE_ADDRESS');
    });
    app.use(errorHandler);
    const response = await request(app).get('/send');
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: { code: 'MEDIA_URL_NOT_ALLOWED', details: { reason: 'PRIVATE_ADDRESS' } },
    });
  });
});

describe('recusas de mídia do broker', () => {
  const brokerResponse = (status: number, body: unknown) =>
    ({ status, text: async () => JSON.stringify(body), headers: { get: () => null } }) as never;

  it('lê o reason do corpo de erro do broker (no topo ou em details.reason)', async () => {
    const top = await handleWhatsAppBrokerError(
      brokerResponse(400, { error: { code: 'MEDIA_URL_NOT_ALLOWED', message: 'x', reason: 'HOST_NOT_ALLOWED', details: { reason: 'HOST_NOT_ALLOWED' } } })
    ).catch((error: unknown) => error);
    expect(top).toMatchObject({ code: 'MEDIA_URL_NOT_ALLOWED', brokerStatus: 400, details: { reason: 'HOST_NOT_ALLOWED' } });
    const nested = await handleWhatsAppBrokerError(
      brokerResponse(424, { error: { code: 'MEDIA_FETCH_FAILED', message: 'Timeout', details: { reason: 'TIMEOUT' } } })
    ).catch((error: unknown) => error);
    expect(nested).toMatchObject({ code: 'MEDIA_FETCH_FAILED', brokerStatus: 424, details: { reason: 'TIMEOUT' } });
    const plain = await handleWhatsAppBrokerError(brokerResponse(422, { error: { code: 'INVALID_TO', message: 'x' } })).catch(
      (error: unknown) => error
    );
    expect((plain as WhatsAppBrokerError).details).toBeUndefined();
  });

  it('não traduz recusa de mídia para INVALID_TO (400) nem BROKER_TIMEOUT (mensagem com "timeout")', () => {
    for (const [code, status] of [['MEDIA_URL_NOT_ALLOWED', 400], ['MEDIA_TOO_LARGE', 413], ['MEDIA_FETCH_FAILED', 424]] as const) {
      expect(translateWhatsAppBrokerError(new WhatsAppBrokerError('download timeout', { code, brokerStatus: status }))).toBeNull();
    }
    expect(translateWhatsAppBrokerError(new WhatsAppBrokerError('bad', { code: 'INVALID_PAYLOAD', brokerStatus: 400 }))?.code).toBe('INVALID_TO');
  });

  it('vira 400/413/424 com o mesmo código e reason para o cliente', async () => {
    const app = express();
    app.get('/:code/:status', (req) => {
      throw toBrokerMediaRejection(
        new WhatsAppBrokerError('x', { code: req.params.code, brokerStatus: Number(req.params.status), details: { reason: 'NETWORK_ERROR' } })
      );
    });
    app.use(errorHandler);
    const fetchFailed = await request(app).get('/MEDIA_FETCH_FAILED/424');
    expect(fetchFailed.status).toBe(424);
    expect(fetchFailed.body.error).toMatchObject({ code: 'MEDIA_FETCH_FAILED', details: { reason: 'NETWORK_ERROR' } });
    expect((await request(app).get('/MEDIA_TOO_LARGE/413')).status).toBe(413);
    const notAllowed = await request(app).get('/MEDIA_URL_NOT_ALLOWED/400');
    expect(notAllowed.status).toBe(400);
    expect(notAllowed.body.error.code).toBe('MEDIA_URL_NOT_ALLOWED');
    expect(toBrokerMediaRejection(new WhatsAppBrokerError('x', { code: 'INVALID_TO', brokerStatus: 422 }))).toBeNull();
  });
});

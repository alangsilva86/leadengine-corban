import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { SIGNATURE_TOLERANCE_SECONDS } from '../contract';
import {
  INTEGRATION_CREDENTIALS_KEY_ENV,
  IntegrationSecretsNotConfiguredError,
  isIntegrationSecretBoxConfigured,
  openIntegrationSecret,
  sealIntegrationSecret,
} from '../secret-box';
import {
  buildCanonicalString,
  isWithinSignatureTolerance,
  parseSignatureTimestamp,
  signMargensRequest,
  verifyMargensSignature,
} from '../signature';

const SECRET = 'mgs_segredo-de-teste';
const input = { timestamp: '1795615200', method: 'post', pathWithQuery: '/api/integrations/margens/events', rawBody: '{"events":[]}' };

describe('assinatura das requisições do Margens', () => {
  it('monta a string canônica do contrato e assina com HMAC-SHA256', () => {
    const bodyHash = createHash('sha256').update(input.rawBody).digest('hex');
    const canonical = ['v1', '1795615200', 'POST', '/api/integrations/margens/events', bodyHash].join('\n');
    expect(buildCanonicalString(input)).toBe(canonical);
    expect(signMargensRequest(SECRET, input)).toBe(`v1=${createHmac('sha256', SECRET).update(canonical).digest('hex')}`);
  });

  it('requisição sem corpo usa a string vazia; a query faz parte do que é assinado', () => {
    const get = { timestamp: '1795615200', method: 'GET', pathWithQuery: '/api/integrations/margens/feedback?after=12&limit=200', rawBody: '' };
    expect(buildCanonicalString(get).endsWith(createHash('sha256').update('').digest('hex'))).toBe(true);
    const signature = signMargensRequest(SECRET, get);
    expect(verifyMargensSignature(SECRET, signature, get)).toBe(true);
    expect(verifyMargensSignature(SECRET, signature, { ...get, pathWithQuery: '/api/integrations/margens/feedback?after=13&limit=200' })).toBe(false);
  });

  it('recusa corpo, método, horário ou segredo diferentes e assinatura malformada', () => {
    const signature = signMargensRequest(SECRET, input);
    expect(verifyMargensSignature(SECRET, signature, input)).toBe(true);
    expect(verifyMargensSignature(SECRET, signature, { ...input, rawBody: '{"events":[{}]}' })).toBe(false);
    expect(verifyMargensSignature(SECRET, signature, { ...input, method: 'PUT' })).toBe(false);
    expect(verifyMargensSignature(SECRET, signature, { ...input, timestamp: '1795615201' })).toBe(false);
    expect(verifyMargensSignature('outro-segredo', signature, input)).toBe(false);
    for (const malformed of [null, undefined, '', 'v1=', signature.slice(3), signature.toUpperCase(), `${signature}00`, `v2=${signature.slice(3)}`]) {
      expect(verifyMargensSignature(SECRET, malformed, input)).toBe(false);
    }
  });

  it('aceita o relógio dentro da tolerância do contrato e recusa fora dela', () => {
    const nowMs = 1_795_615_200_000;
    expect(SIGNATURE_TOLERANCE_SECONDS).toBe(300);
    expect(isWithinSignatureTolerance(1_795_615_200 - 300, nowMs)).toBe(true);
    expect(isWithinSignatureTolerance(1_795_615_200 + 300, nowMs)).toBe(true);
    expect(isWithinSignatureTolerance(1_795_615_200 - 301, nowMs)).toBe(false);
    expect(isWithinSignatureTolerance(1_795_615_200 + 301, nowMs)).toBe(false);
    expect(parseSignatureTimestamp('1795615200')).toBe(1_795_615_200);
    for (const invalid of ['', ' 1795615200', '1795615200.5', '-1', '1e9', 'agora', null, undefined]) {
      expect(parseSignatureTimestamp(invalid)).toBeNull();
    }
  });
});

describe('cofre dos segredos (AES-256-GCM)', () => {
  const env = { [INTEGRATION_CREDENTIALS_KEY_ENV]: Buffer.alloc(32, 9).toString('base64') } as NodeJS.ProcessEnv;
  const aad = 'integration-credential:margens:t1:mgk_abc';

  it('cifra com IV aleatório e só abre com a mesma chave e o mesmo AAD', () => {
    const first = sealIntegrationSecret(SECRET, aad, env);
    const second = sealIntegrationSecret(SECRET, aad, env);
    expect(first).toMatch(/^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain(SECRET);
    expect(openIntegrationSecret(first, aad, env)).toBe(SECRET);
    // Texto cifrado copiado para outra credencial (outro AAD) não abre.
    expect(() => openIntegrationSecret(first, 'integration-credential:margens:t2:mgk_abc', env)).toThrow();
    // Outra chave não abre.
    expect(() => openIntegrationSecret(first, aad, { [INTEGRATION_CREDENTIALS_KEY_ENV]: Buffer.alloc(32, 1).toString('hex') } as NodeJS.ProcessEnv)).toThrow();
    // Adulteração é detectada pela tag.
    const [version, iv, tag, data] = first.split('.');
    const bytes = Buffer.from(data!, 'base64url');
    bytes[0] = bytes[0]! ^ 0x01;
    expect(() => openIntegrationSecret([version, iv, tag, bytes.toString('base64url')].join('.'), aad, env)).toThrow();
    const tagBytes = Buffer.from(tag!, 'base64url');
    tagBytes[0] = tagBytes[0]! ^ 0x01;
    expect(() => openIntegrationSecret([version, iv, tagBytes.toString('base64url'), data].join('.'), aad, env)).toThrow();
    expect(() => openIntegrationSecret('texto-em-claro', aad, env)).toThrow();
  });

  it('exige a variável de ambiente com 32 bytes (base64 ou hex); sem ela o recurso fica desligado', () => {
    expect(isIntegrationSecretBoxConfigured(env)).toBe(true);
    expect(isIntegrationSecretBoxConfigured({ [INTEGRATION_CREDENTIALS_KEY_ENV]: 'f'.repeat(64) } as NodeJS.ProcessEnv)).toBe(true);
    for (const value of [undefined, '', '   ', 'curta', Buffer.alloc(16).toString('base64'), 'f'.repeat(63)]) {
      const bad = { [INTEGRATION_CREDENTIALS_KEY_ENV]: value } as NodeJS.ProcessEnv;
      expect(isIntegrationSecretBoxConfigured(bad)).toBe(false);
      expect(() => sealIntegrationSecret(SECRET, aad, bad)).toThrow(IntegrationSecretsNotConfiguredError);
    }
  });
});

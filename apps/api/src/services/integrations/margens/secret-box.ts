import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Cofre dos segredos de integração (AES-256-GCM).
 *
 * A assinatura HMAC exige o segredo em claro na hora de conferir, então ele não pode ser guardado como hash. Fica
 * cifrado em repouso com uma chave que só existe no ambiente (`INTEGRATION_CREDENTIALS_ENCRYPTION_KEY`): quem lê o
 * banco (dump, réplica, backup) não assina requisições.
 *
 *   formato  v1.<iv>.<tag>.<ciphertext>   (base64url; iv de 12 bytes aleatório por segredo, tag de 16 bytes)
 *   AAD      identifica a linha (tenant + keyId): um texto cifrado copiado para outra credencial não abre.
 *
 * Sem a variável o recurso fica desligado: criar credencial e conferir assinatura respondem 503.
 */

export const INTEGRATION_CREDENTIALS_KEY_ENV = 'INTEGRATION_CREDENTIALS_ENCRYPTION_KEY';

const VERSION = 'v1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class IntegrationSecretsNotConfiguredError extends Error {
  public readonly code = 'INTEGRATION_NOT_CONFIGURED';
  public readonly status = 503;

  constructor(reason: 'missing' | 'invalid') {
    super(
      reason === 'missing'
        ? `${INTEGRATION_CREDENTIALS_KEY_ENV} não está configurada.`
        : `${INTEGRATION_CREDENTIALS_KEY_ENV} precisa ter 32 bytes em base64 ou 64 caracteres hexadecimais.`
    );
    this.name = 'IntegrationSecretsNotConfiguredError';
  }
}

/** Aceita 64 hex ou base64/base64url de exatamente 32 bytes. Nada de derivar chave de texto curto. */
const decodeKey = (raw: string): Buffer | null => {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex');
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return decoded.length === KEY_BYTES ? decoded : null;
};

const readKey = (env: NodeJS.ProcessEnv): Buffer => {
  const raw = env[INTEGRATION_CREDENTIALS_KEY_ENV];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new IntegrationSecretsNotConfiguredError('missing');
  }
  const key = decodeKey(raw);
  if (!key) {
    throw new IntegrationSecretsNotConfiguredError('invalid');
  }
  return key;
};

/** `true` quando a chave do cofre está presente e bem formada. Lido a cada chamada (sem cache) de propósito. */
export const isIntegrationSecretBoxConfigured = (env: NodeJS.ProcessEnv = process.env): boolean => {
  try {
    readKey(env);
    return true;
  } catch {
    return false;
  }
};

export const sealIntegrationSecret = (plaintext: string, aad: string, env: NodeJS.ProcessEnv = process.env): string => {
  const key = readKey(env);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
};

/**
 * Abre um segredo. Lança `IntegrationSecretsNotConfiguredError` sem a chave e `Error` quando o texto não abre
 * (chave trocada, linha adulterada, AAD de outra credencial).
 */
export const openIntegrationSecret = (sealed: string, aad: string, env: NodeJS.ProcessEnv = process.env): string => {
  const key = readKey(env);
  const [version, ivPart, tagPart, dataPart, ...rest] = sealed.split('.');
  if (version !== VERSION || !ivPart || !tagPart || dataPart === undefined || rest.length > 0) {
    throw new Error('Segredo de integração em formato desconhecido.');
  }
  const iv = Buffer.from(ivPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Segredo de integração em formato desconhecido.');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString('utf8');
};

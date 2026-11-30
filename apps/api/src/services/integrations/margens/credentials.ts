import { randomBytes } from 'node:crypto';
import type { IntegrationCredential } from '@prisma/client';
import { z } from 'zod';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { openIntegrationSecret, sealIntegrationSecret } from './secret-box';

/**
 * Credenciais da integração Margens: um par keyId + segredo HMAC por tenant (pode haver mais de um ativo, para
 * trocar a chave sem parar a integração). O segredo em claro só existe na resposta da criação; depois disso fica
 * cifrado (secret-box.ts) e nenhuma rota o devolve.
 */

export const MARGENS_PROVIDER = 'margens';

const KEY_ID_PREFIX = 'mgk_';
const SECRET_PREFIX = 'mgs_';
/** Mínimo de tempo entre duas gravações de `lastUsedAt` da mesma credencial (evita um UPDATE por requisição). */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

export const CreateCredentialSchema = z
  .object({
    label: z.string().trim().min(1, 'Informe um rótulo para identificar a credencial.').max(120),
  })
  .strict();

export type CreateCredentialInput = z.infer<typeof CreateCredentialSchema>;

/** Liga o texto cifrado à linha: um segredo copiado para outra credencial (ou outro tenant) não abre. */
const secretAad = (tenantId: string, keyId: string): string => `integration-credential:${MARGENS_PROVIDER}:${tenantId}:${keyId}`;

const generateKeyId = (): string => `${KEY_ID_PREFIX}${randomBytes(12).toString('hex')}`;
const generateSecret = (): string => `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;

export const serializeCredential = (credential: IntegrationCredential) => ({
  id: credential.id,
  provider: credential.provider,
  keyId: credential.keyId,
  label: credential.label,
  createdById: credential.createdById,
  createdAt: credential.createdAt.toISOString(),
  revokedAt: credential.revokedAt ? credential.revokedAt.toISOString() : null,
  revokedById: credential.revokedById,
  lastUsedAt: credential.lastUsedAt ? credential.lastUsedAt.toISOString() : null,
  active: !credential.revokedAt,
});

export type SerializedCredential = ReturnType<typeof serializeCredential>;

/**
 * Cria a credencial e devolve o segredo em claro — a única vez em que ele sai do servidor.
 * Lança `IntegrationSecretsNotConfiguredError` (503) sem a chave do cofre.
 */
export const createMargensCredential = async ({
  tenantId,
  label,
  createdById,
}: {
  tenantId: string;
  label: string;
  createdById: string | null;
}): Promise<{ credential: IntegrationCredential; secret: string }> => {
  const keyId = generateKeyId();
  const secret = generateSecret();
  const credential = await prisma.integrationCredential.create({
    data: {
      tenantId,
      provider: MARGENS_PROVIDER,
      keyId,
      secretCiphertext: sealIntegrationSecret(secret, secretAad(tenantId, keyId)),
      label,
      createdById,
    },
  });
  logger.info('integrations.margens.credential.created', { tenantId, credentialId: credential.id, keyId, createdById });
  return { credential, secret };
};

export const listMargensCredentials = async (tenantId: string): Promise<IntegrationCredential[]> =>
  prisma.integrationCredential.findMany({
    where: { tenantId, provider: MARGENS_PROVIDER },
    orderBy: { createdAt: 'desc' },
  });

/** Revoga (idempotente). `null` quando a credencial não existe neste tenant. */
export const revokeMargensCredential = async ({
  tenantId,
  credentialId,
  revokedById,
  now = new Date(),
}: {
  tenantId: string;
  credentialId: string;
  revokedById: string | null;
  now?: Date;
}): Promise<IntegrationCredential | null> => {
  const existing = await prisma.integrationCredential.findFirst({
    where: { id: credentialId, tenantId, provider: MARGENS_PROVIDER },
  });
  if (!existing) {
    return null;
  }
  if (existing.revokedAt) {
    return existing;
  }
  await prisma.integrationCredential.updateMany({
    where: { id: existing.id, tenantId, revokedAt: null },
    data: { revokedAt: now, revokedById },
  });
  logger.info('integrations.margens.credential.revoked', { tenantId, credentialId: existing.id, keyId: existing.keyId, revokedById });
  return { ...existing, revokedAt: now, revokedById };
};

export type ActiveMargensCredential = { id: string; tenantId: string; keyId: string; secret: string; lastUsedAt: Date | null };

/**
 * Credencial ativa (não revogada, de tenant ativo) com o segredo aberto, ou `null`. Um segredo que não abre
 * (chave do cofre trocada, linha adulterada) é registrado em log e tratado como credencial inexistente.
 */
/** Só os identificadores (nunca o segredo) das credenciais não revogadas, de todos os tenants. */
export const listActiveMargensKeyIds = async (): Promise<string[]> => {
  const rows = await prisma.integrationCredential.findMany({ where: { provider: MARGENS_PROVIDER, revokedAt: null }, select: { keyId: true } });
  return (rows ?? []).map((row) => row.keyId);
};

export const findActiveMargensCredential = async (keyId: string): Promise<ActiveMargensCredential | null> => {
  const credential = await prisma.integrationCredential.findUnique({ where: { keyId } });
  if (!credential || credential.provider !== MARGENS_PROVIDER || credential.revokedAt) {
    return null;
  }
  const tenant = await prisma.tenant.findUnique({ where: { id: credential.tenantId }, select: { isActive: true } });
  if (!tenant?.isActive) {
    return null;
  }
  try {
    const secret = openIntegrationSecret(credential.secretCiphertext, secretAad(credential.tenantId, credential.keyId));
    return { id: credential.id, tenantId: credential.tenantId, keyId: credential.keyId, secret, lastUsedAt: credential.lastUsedAt };
  } catch (error) {
    logger.error('integrations.margens.credential.secret_unreadable', {
      alert: true,
      tenantId: credential.tenantId,
      credentialId: credential.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
};

/** Marca o uso (no máximo uma gravação por minuto por credencial). Nunca interrompe a requisição. */
export const touchMargensCredential = async (credential: Pick<ActiveMargensCredential, 'id' | 'lastUsedAt'>, now: Date): Promise<void> => {
  if (credential.lastUsedAt && now.getTime() - credential.lastUsedAt.getTime() < LAST_USED_WRITE_INTERVAL_MS) {
    return;
  }
  try {
    await prisma.integrationCredential.updateMany({ where: { id: credential.id }, data: { lastUsedAt: now } });
  } catch (error) {
    logger.warn('integrations.margens.credential.touch_failed', {
      credentialId: credential.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

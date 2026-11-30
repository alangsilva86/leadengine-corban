import { openIntegrationSecret, sealIntegrationSecret } from '../margens/secret-box';

/**
 * Tokens da Meta em repouso: mesmo cofre AES-256-GCM das credenciais do Margens
 * (INTEGRATION_CREDENTIALS_ENCRYPTION_KEY). O AAD amarra o texto cifrado à linha: copiar o token de uma Página para
 * outra linha não abre.
 */

export const assetTokenAad = (kind: string, externalId: string) => `meta-asset:${kind}:${externalId}`;
export const authorizationTokenAad = (authorizationId: string) => `meta-authorization:${authorizationId}`;

export const sealAssetToken = (token: string, kind: string, externalId: string) =>
  sealIntegrationSecret(token, assetTokenAad(kind, externalId));

export const openAssetToken = (asset: { kind: string; externalId: string; tokenCiphertext: string }) =>
  openIntegrationSecret(asset.tokenCiphertext, assetTokenAad(asset.kind, asset.externalId));

/** Token do login de leads, guardado à parte do de mensagens (MetaAsset.leadsTokenCiphertext). */
export const leadsTokenAad = (kind: string, externalId: string) => `${assetTokenAad(kind, externalId)}:leads`;

export const sealAssetLeadsToken = (token: string, kind: string, externalId: string) =>
  sealIntegrationSecret(token, leadsTokenAad(kind, externalId));

export const openAssetLeadsToken = (asset: { kind: string; externalId: string; leadsTokenCiphertext: string }) =>
  openIntegrationSecret(asset.leadsTokenCiphertext, leadsTokenAad(asset.kind, asset.externalId));

export const sealAuthorizationToken = (token: string, authorizationId: string) =>
  sealIntegrationSecret(token, authorizationTokenAad(authorizationId));

export const openAuthorizationToken = (authorization: { id: string; tokenCiphertext: string }) =>
  openIntegrationSecret(authorization.tokenCiphertext, authorizationTokenAad(authorization.id));

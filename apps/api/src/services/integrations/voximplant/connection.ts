import type { VoximplantConnection } from '@prisma/client';

import { openIntegrationSecret } from '../margens/secret-box';
import { voxError, VoximplantClient } from './client';

type Identity = Pick<VoximplantConnection, 'tenantId' | 'apiHost' | 'accountName'>;

/** Dados associados à cifra do token: a credencial só abre para o mesmo tenant, servidor e conta. */
export const connectionAad = ({ tenantId, apiHost, accountName }: Identity): string =>
  `voximplant:${tenantId}:${apiHost}:${accountName}`;

export function clientForConnection(
  connection: Identity & Pick<VoximplantConnection, 'tokenCiphertext'>,
  send?: typeof fetch,
): VoximplantClient {
  let token: string;
  try {
    token = openIntegrationSecret(connection.tokenCiphertext, connectionAad(connection));
  } catch {
    throw voxError(503, 'SECRET_UNAVAILABLE', 'A credencial da Vox está indisponível. Atualize a conexão.');
  }
  return new VoximplantClient({ apiHost: connection.apiHost, accountName: connection.accountName, token }, send);
}

/**
 * Erro com status HTTP e código estável. A API lê `body.error.code`/`message` (whatsapp-broker-client.ts)
 * e trata 404 como instância inexistente, 409 como sessão desconectada e 400/422 como destinatário inválido.
 */
export class BrokerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Campos extras no corpo do erro, ao lado de `code`/`message` (ex.: `reason` do MEDIA_URL_NOT_ALLOWED). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BrokerError';
  }
}

export const instanceNotFound = (id: string): BrokerError =>
  new BrokerError(404, 'INSTANCE_NOT_FOUND', `Instância "${id}" não encontrada`);

export const sessionNotConnected = (id: string): BrokerError =>
  new BrokerError(409, 'SESSION_NOT_CONNECTED', `A sessão da instância "${id}" não está conectada`);

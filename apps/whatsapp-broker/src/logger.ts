import { pino, type Logger } from 'pino';

export type { Logger };

export const createLogger = (level: string): Logger =>
  pino({
    level,
    base: { service: 'whatsapp-broker' },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Nunca registrar segredos que eventualmente apareçam em objetos logados.
    redact: {
      paths: ['apiKey', 'headers["x-api-key"]', 'headers.authorization', 'hmacSecret', 'mediaKey', 'qr'],
      censor: '[redacted]',
    },
  });

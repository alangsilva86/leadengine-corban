import { mkdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';

import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createApp } from './server.js';
import { SessionManager } from './instances/manager.js';
import { WebhookDispatcher } from './webhook/dispatcher.js';

/**
 * Orçamento do encerramento (o Compose de produção dá 20 s de stop_grace_period; o padrão do Docker é 10 s):
 * até 4 s para as requisições em andamento (um envio cortado no meio pode ter saído e voltar como erro → reenvio
 * duplicado), até 4 s para entregar webhooks; o resto vai para o spool. Saída forçada aos 9 s.
 */
const HTTP_DRAIN_MS = 4_000;
const SHUTDOWN_FLUSH_MS = 4_000;
const FORCE_EXIT_MS = 9_000;
const SPOOL_FILE = 'webhook-spool.json';

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

const main = async (): Promise<void> => {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger(config.logLevel);
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });

  if (!config.webhook.hmacSecret) {
    // Em produção loadConfig já recusou subir. Fora dela a API só exige assinatura com
    // WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE=true: avisamos alto.
    logger.warn('BROKER_WEBHOOK_HMAC_SECRET vazio: webhooks vão sem assinatura e a API os rejeita (401) quando exige assinatura');
  }
  if (!config.webhook.defaultUrl) {
    logger.info('BROKER_WEBHOOK_URL vazio: será usado o webhookUrl que a API envia ao criar cada instância');
  }

  const dispatcher = new WebhookDispatcher({
    apiKey: config.webhook.apiKey,
    hmacSecret: config.webhook.hmacSecret,
    logger: logger.child({ module: 'webhook' }),
  });
  // Webhooks que o encerramento anterior não entregou vão antes de qualquer evento novo (ordem por instância).
  const spoolFile = path.join(config.dataDir, SPOOL_FILE);
  try {
    dispatcher.restoreFrom(spoolFile);
  } catch (error) {
    logger.error({ error }, 'falha ao ler o spool de webhooks');
  }
  const spool = (): void => {
    try {
      const count = dispatcher.spoolTo(spoolFile);
      if (count > 0) logger.warn({ pending: count }, 'webhooks pendentes gravados para o próximo boot');
    } catch (error) {
      logger.error({ error, pending: dispatcher.pending() }, 'falha ao gravar o spool: webhooks pendentes descartados');
    }
  };

  const manager = new SessionManager({ config, logger, webhook: dispatcher });
  await manager.init();

  const app = createApp({ service: manager, apiKey: config.apiKey, logger, defaultWebhookUrl: config.webhook.defaultUrl });
  const server: Server = await new Promise((resolve, reject) => {
    const listening = app.listen(config.port, config.host, () => resolve(listening));
    listening.once('error', reject);
  });
  logger.info({ host: config.host, port: config.port, dataDir: config.dataDir }, 'broker WhatsApp no ar');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'encerrando broker (sessões continuam pareadas)');
    const forceExit = setTimeout(() => {
      logger.error('encerramento demorou demais; saindo à força');
      spool();
      logger.flush();
      process.exit(1);
    }, FORCE_EXIT_MS);
    forceExit.unref();

    // Para de aceitar conexões e espera (com teto) as requisições em andamento — envios principalmente.
    const httpClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    await Promise.race([httpClosed, delay(HTTP_DRAIN_MS)]);
    server.closeAllConnections();

    await manager.shutdown();
    await dispatcher.flush(SHUTDOWN_FLUSH_MS);
    spool();
    logger.info('broker encerrado');
    logger.flush();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'promise rejeitada sem tratamento');
  });
};

main().catch((error: unknown) => {
  console.error('Falha ao iniciar o broker WhatsApp:', error);
  process.exit(1);
});

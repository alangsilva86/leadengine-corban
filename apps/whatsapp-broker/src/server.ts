import { randomUUID } from 'node:crypto';

import express, { type NextFunction, type Request, type Response } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';

import { BrokerError, instanceNotFound } from './errors.js';
import { requireApiKey } from './http/auth.js';
import type { BrokerService, InstanceView, SendKind } from './service.js';

export type AppOptions = {
  service: BrokerService;
  apiKey: string;
  logger: Logger;
  /** URL de webhook usada quando a API não manda `webhookUrl` no create. */
  defaultWebhookUrl?: string | null;
};

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

const asyncRoute =
  (handler: AsyncHandler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res).catch(next);
  };

const readTrimmed = (...candidates: unknown[]): string | null => {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
};

/** Tenant pedido na query (`tenantId`) ou no header `X-Tenant-Id` — a API manda os dois no list/create. */
const requestedTenant = (req: Request): string | null => readTrimmed(req.query.tenantId, req.header('x-tenant-id'));

const bodyOf = (req: Request): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

const CreateBodySchema = z.object({
  id: z.string().optional(),
  instanceId: z.string().optional(),
  name: z.string().optional(),
  webhookUrl: z.string().optional(),
});

const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

export const createApp = ({ service, apiKey, logger, defaultWebhookUrl = null }: AppOptions): express.Express => {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use((req, res, next) => {
    const requestId = readTrimmed(req.header('x-request-id')) ?? randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const startedAt = Date.now();
    res.on('finish', () => {
      // /health é chamado antes de toda listagem da API: fica em debug para não poluir o log.
      const level = req.path === '/health' ? 'debug' : res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level](
        { method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - startedAt, requestId },
        'requisição HTTP',
      );
    });
    next();
  });

  app.use(requireApiKey(apiKey));
  app.use(express.json({ limit: '1mb' }));

  /** Instância da rota; quando a requisição informa tenant, ele precisa bater (senão 404, sem revelar que existe). */
  const findInstance = (req: Request): InstanceView => {
    const id = req.params.id ?? '';
    const instance = service.get(id);
    const tenant = requestedTenant(req);
    if (!instance || (tenant && instance.tenantId !== tenant)) throw instanceNotFound(id);
    return instance;
  };

  // E1
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  // E2
  app.get('/instances', (req, res) => {
    res.json({ instances: service.list(requestedTenant(req)) });
  });

  // E3
  app.post(
    '/instances',
    asyncRoute(async (req, res) => {
      const parsed = CreateBodySchema.safeParse(bodyOf(req));
      if (!parsed.success) {
        throw new BrokerError(400, 'INVALID_PAYLOAD', 'Campos id/instanceId/name/webhookUrl precisam ser texto');
      }
      const body = parsed.data;
      const tenantId = readTrimmed(requestedTenant(req), bodyOf(req).tenantId);
      if (!tenantId) {
        throw new BrokerError(400, 'TENANT_REQUIRED', 'Informe o tenant em ?tenantId= ou no header X-Tenant-Id');
      }
      const id = readTrimmed(body.id, body.instanceId, body.name);
      if (!id) {
        throw new BrokerError(400, 'INSTANCE_ID_REQUIRED', 'Informe id (ou instanceId/name)');
      }
      if (id.length > 128) {
        throw new BrokerError(400, 'INVALID_INSTANCE_ID', 'O id da instância pode ter no máximo 128 caracteres');
      }
      const webhookUrl = readTrimmed(body.webhookUrl) ?? defaultWebhookUrl;
      if (webhookUrl && !isHttpUrl(webhookUrl)) {
        throw new BrokerError(400, 'INVALID_WEBHOOK_URL', 'webhookUrl precisa ser uma URL http(s) absoluta');
      }

      const { created, instance } = await service.create({
        id,
        name: readTrimmed(body.name) ?? id,
        tenantId,
        webhookUrl: webhookUrl ?? null,
      });
      res.status(created ? 201 : 200).json({ instance });
    }),
  );

  app.get('/instances/:id', (req, res) => {
    res.json({ instance: findInstance(req) });
  });

  // E4 e E5: sempre JSON (a API aceita JSON no qr.png e decodifica o data URL quando precisa da imagem).
  const qrStatusRoute = asyncRoute(async (req, res) => {
    const instance = findInstance(req);
    res.json(await service.qrStatus(instance.id));
  });
  app.get('/instances/:id/qr.png', qrStatusRoute);
  app.get('/instances/:id/status', qrStatusRoute);

  // E6
  app.post(
    '/instances/:id/logout',
    asyncRoute(async (req, res) => {
      await service.logout(findInstance(req).id);
      res.json({ ok: true });
    }),
  );

  // E7
  app.post(
    '/instances/:id/session/wipe',
    asyncRoute(async (req, res) => {
      await service.wipe(findInstance(req).id);
      res.json({ ok: true });
    }),
  );

  // E8
  app.delete(
    '/instances/:id',
    asyncRoute(async (req, res) => {
      await service.remove(findInstance(req).id);
      res.json({ ok: true });
    }),
  );

  // E9 e E10
  const sendRoute = (kind: SendKind) =>
    asyncRoute(async (req, res) => {
      const instance = findInstance(req);
      const body = bodyOf(req);
      if (!readTrimmed(body.to)) {
        throw new BrokerError(422, 'INVALID_TO', 'Campo "to" é obrigatório');
      }
      const { result, replayed } = await service.send(instance.id, body, {
        kind,
        idempotencyKey: readTrimmed(req.header('idempotency-key')),
      });
      if (replayed) res.setHeader('Idempotent-Replayed', 'true');
      res.json(result);
    });
  app.post('/instances/:id/send-text', sendRoute('text'));
  app.post('/instances/:id/send-media', sendRoute('media'));

  // E11
  app.post(
    '/instances/:id/media/download',
    asyncRoute(async (req, res) => {
      const instance = findInstance(req);
      const { buffer, mimeType } = await service.downloadMedia(instance.id, bodyOf(req));
      res.status(200);
      res.setHeader('Content-Type', mimeType ?? 'application/octet-stream');
      res.setHeader('Content-Length', String(buffer.length));
      res.end(buffer);
    }),
  );

  // E12
  app.post(
    '/instances/:id/pair',
    asyncRoute(async (req, res) => {
      const instance = findInstance(req);
      const phoneNumber = readTrimmed(bodyOf(req).phoneNumber, bodyOf(req).phone);
      if (!phoneNumber) {
        throw new BrokerError(400, 'PHONE_NUMBER_REQUIRED', 'Informe phoneNumber para gerar o código de pareamento');
      }
      res.json(await service.pair(instance.id, phoneNumber));
    }),
  );

  app.use((req, res) => {
    res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Rota ${req.method} ${req.path} não existe`, requestId: res.locals.requestId },
    });
  });

  // Toda resposta de erro é JSON: { error: { code, message, requestId } }.
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = res.locals.requestId as string | undefined;
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Erro interno no broker';
    let details: Record<string, unknown> | undefined;

    if (error instanceof BrokerError) {
      ({ status, code, message, details } = error);
    } else if ((error as { type?: string }).type === 'entity.parse.failed') {
      status = 400;
      code = 'INVALID_JSON';
      message = 'Corpo JSON inválido';
    } else if ((error as { type?: string }).type === 'entity.too.large') {
      status = 413;
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Corpo maior que 1 MB';
    } else if (error instanceof URIError) {
      status = 400;
      code = 'INVALID_PATH';
      message = 'Caminho com codificação inválida';
    }

    if (status >= 500) {
      logger.error({ error, method: req.method, path: req.path, requestId }, 'erro ao processar requisição');
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(status).json({ error: { ...details, code, message, requestId: requestId ?? null } });
  });

  return app;
};

import { createHash, timingSafeEqual } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/** Comparação em tempo constante (o hash iguala os tamanhos, então nem o tamanho da chave vaza). */
export const safeEqual = (provided: string, expected: string): boolean =>
  timingSafeEqual(digest(provided), digest(expected)) && provided.length === expected.length;

const readProvidedKey = (req: Request): string | null => {
  const header = req.header('x-api-key');
  if (header && header.trim()) return header.trim();
  const authorization = req.header('authorization');
  const bearer = authorization ? /^bearer\s+(.+)$/i.exec(authorization.trim())?.[1] : undefined;
  return bearer?.trim() || null;
};

/** Exige `X-API-Key` (ou `Authorization: Bearer`) igual a BROKER_API_KEY em todas as rotas, exceto GET /health. */
export const requireApiKey =
  (expectedKey: string) =>
  (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' && req.path === '/health') {
      next();
      return;
    }
    const provided = readProvidedKey(req);
    if (!provided || !safeEqual(provided, expectedKey)) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'X-API-Key ausente ou inválida', requestId: res.locals.requestId ?? null },
      });
      return;
    }
    next();
  };

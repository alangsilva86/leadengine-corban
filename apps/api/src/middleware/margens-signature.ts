import type { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';

import { logger } from '../config/logger';
import { HEADER_KEY_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP } from '../services/integrations/margens/contract';
import { findActiveMargensCredential, listActiveMargensKeyIds, touchMargensCredential } from '../services/integrations/margens/credentials';
import { isIntegrationSecretBoxConfigured } from '../services/integrations/margens/secret-box';
import {
  isWithinSignatureTolerance,
  parseSignatureTimestamp,
  verifyMargensSignature,
} from '../services/integrations/margens/signature';

/**
 * Autenticação das requisições do Margens (contract.ts): `x-margens-key-id` identifica a credencial — e, por ela, o
 * tenant; o corpo nunca informa tenant — e `x-margens-signature` prova a posse do segredo sobre método, caminho,
 * corpo bruto e horário.
 *
 * Qualquer falha de autenticação (cabeçalho ausente ou malformado, relógio fora da tolerância, chave desconhecida ou
 * revogada, tenant inativo, assinatura errada) responde o MESMO 401, sem dizer o motivo; o motivo vai só para o log.
 * Chave desconhecida também paga o custo de um HMAC, para o tempo de resposta não revelar se o keyId existe.
 *
 * Precisa do corpo bruto em `req.rawBody` (app/security.ts monta o parser bruto nas rotas assinadas, antes do
 * express.json). Sem ele a assinatura é conferida sobre o corpo vazio e a requisição com corpo é recusada.
 */

export type MargensRequestAuth = { tenantId: string; credentialId: string; keyId: string };

export type MargensAuthFailureReason =
  | 'not_configured'
  | 'missing_headers'
  | 'invalid_timestamp'
  | 'clock_skew'
  | 'unknown_key'
  | 'invalid_signature'
  /** O IP já esgotou o limite de requisições sem assinatura válida: recusada ANTES de qualquer leitura no banco. */
  | 'rate_limited';

export type MargensAuthResult = { ok: true; auth: MargensRequestAuth } | { ok: false; reason: MargensAuthFailureReason };

type RawBodyRequest = Request & { rawBody?: Buffer };

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;
/** Segredo usado só para gastar o mesmo tempo quando o keyId não existe. */
const DECOY_SECRET = 'margens-signature-decoy-secret';

const EMPTY_BODY = Buffer.alloc(0);

const readHeader = (req: Request, name: string): string | null => {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim().length > 0 ? first.trim() : null;
};

const results = new WeakMap<Request, Promise<MargensAuthResult>>();

const RATE_LIMIT_WINDOW_MS = 10_000;
/** Sem assinatura válida: o mesmo teto apertado por IP do webhook do broker. */
const UNAUTHENTICATED_MAX_REQUESTS = 60;
/** Acima disto o mapa de IPs é varrido (entradas com a janela vencida saem). */
const THROTTLE_SWEEP_SIZE = 10_000;

/**
 * Contador das requisições que NÃO passaram na autenticação (janela fixa de 10 s), consultado ANTES de conferir a
 * credencial. Duas chaves:
 *   * por IP: esgotado o limite, a requisição é recusada sem tocar no banco — a não ser que traga o identificador
 *     de uma credencial ativa (lista em memória, renovada no máximo a cada 30 s): quem tem assinatura válida
 *     continua atendido mesmo dividindo o IP com quem está errando;
 *   * por IP + identificador: quem insiste com um identificador real e assinatura errada também esgota.
 * Assim uma enxurrada não autenticada custa, por IP e por janela, no máximo 60 leituras de credencial (mais 60 por
 * identificador real que o atacante conheça) — e não uma por requisição.
 */
const createFailureThrottle = () => {
  const windows = new Map<string, { count: number; resetAt: number }>();
  const current = (key: string, nowMs: number) => {
    const entry = windows.get(key);
    if (entry && entry.resetAt > nowMs) return entry;
    if (entry) windows.delete(key);
    return null;
  };
  return {
    isExhausted: (key: string, nowMs: number): boolean => (current(key, nowMs)?.count ?? 0) >= UNAUTHENTICATED_MAX_REQUESTS,
    hit: (key: string, nowMs: number): void => {
      const entry = current(key, nowMs);
      if (entry) {
        entry.count += 1;
        return;
      }
      if (windows.size >= THROTTLE_SWEEP_SIZE) {
        for (const [candidate, value] of windows) {
          if (value.resetAt <= nowMs) windows.delete(candidate);
        }
      }
      windows.set(key, { count: 1, resetAt: nowMs + RATE_LIMIT_WINDOW_MS });
    },
  };
};

/** Um por processo em produção; `createMargensRateLimiter` começa uma janela nova (cada app de teste tem a sua). */
let failureThrottle = createFailureThrottle();

const clientKey = (req: Request): string => req.ip ?? req.socket?.remoteAddress ?? 'unknown';

const KNOWN_KEYS_TTL_MS = 30_000;
let knownKeys: { ids: Set<string>; loadedAt: number } | null = null;

/** Identificadores das credenciais ativas, em memória: uma leitura a cada 30 s, não importa quantas requisições. */
const loadKnownKeyIds = async (nowMs: number): Promise<Set<string>> => {
  if (knownKeys && nowMs - knownKeys.loadedAt < KNOWN_KEYS_TTL_MS) {
    return knownKeys.ids;
  }
  knownKeys = { ids: new Set(await listActiveMargensKeyIds()), loadedAt: nowMs };
  return knownKeys.ids;
};

const RATE_LIMITED: MargensAuthResult = { ok: false, reason: 'rate_limited' };

const resolveMargensAuth = async (req: Request, now: Date): Promise<MargensAuthResult> => {
  const throttle = failureThrottle;
  const nowMs = now.getTime();
  const ipKey = clientKey(req);
  let failureKey = ipKey;
  if (throttle.isExhausted(ipKey, nowMs)) {
    // IP esgotado: só segue para o banco quem traz o identificador de uma credencial ativa — e com teto próprio.
    const keyId = readHeader(req, HEADER_KEY_ID);
    if (!keyId || !KEY_ID_PATTERN.test(keyId) || !isIntegrationSecretBoxConfigured()) {
      return RATE_LIMITED;
    }
    failureKey = `${ipKey}|${keyId}`;
    if (throttle.isExhausted(failureKey, nowMs) || !(await loadKnownKeyIds(nowMs)).has(keyId)) {
      return RATE_LIMITED;
    }
  }
  const outcome = await computeMargensAuth(req as RawBodyRequest, now);
  if (!outcome.ok) throttle.hit(failureKey, nowMs);
  return outcome;
};

const computeMargensAuth = async (req: RawBodyRequest, now: Date): Promise<MargensAuthResult> => {
  if (!isIntegrationSecretBoxConfigured()) {
    return { ok: false, reason: 'not_configured' };
  }

  const keyId = readHeader(req, HEADER_KEY_ID);
  const timestamp = readHeader(req, HEADER_TIMESTAMP);
  const signature = readHeader(req, HEADER_SIGNATURE);
  if (!keyId || !timestamp || !signature || !KEY_ID_PATTERN.test(keyId)) {
    return { ok: false, reason: 'missing_headers' };
  }

  const timestampSeconds = parseSignatureTimestamp(timestamp);
  if (timestampSeconds === null) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  if (!isWithinSignatureTolerance(timestampSeconds, now.getTime())) {
    return { ok: false, reason: 'clock_skew' };
  }

  const signed = {
    timestamp,
    method: req.method,
    pathWithQuery: req.originalUrl,
    rawBody: Buffer.isBuffer(req.rawBody) ? req.rawBody : EMPTY_BODY,
  };

  const credential = await findActiveMargensCredential(keyId);
  if (!credential) {
    verifyMargensSignature(DECOY_SECRET, signature, signed);
    return { ok: false, reason: 'unknown_key' };
  }
  if (!verifyMargensSignature(credential.secret, signature, signed)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  void touchMargensCredential(credential, now);
  return { ok: true, auth: { tenantId: credential.tenantId, credentialId: credential.id, keyId: credential.keyId } };
};

/**
 * Resultado memorizado por requisição: o limiter global, o limiter da rota e a verificação consultam a mesma
 * resposta — no máximo uma busca no banco e um HMAC por requisição.
 *
 * O limite de taxa vem ANTES do banco (ver `createFailureThrottle`): se o IP já esgotou o limite de requisições sem
 * assinatura válida na janela e não traz o identificador de uma credencial ativa, a resposta é `rate_limited` sem
 * nenhuma leitura de credencial. Cada falha de autenticação conta uma vez.
 */
export const authenticateMargensRequest = (req: Request, now: Date = new Date()): Promise<MargensAuthResult> => {
  const cached = results.get(req);
  if (cached) {
    return cached;
  }
  const result = resolveMargensAuth(req, now).catch((error): MargensAuthResult => {
    // Falha de infraestrutura (banco fora do ar) não pode virar 401 "definitivo": deixa o erro seguir como 5xx.
    results.delete(req);
    throw error;
  });
  results.set(req, result);
  return result;
};

/** Rotas assinadas pelo Margens (inclui a fila de retorno, que usa a mesma assinatura). */
export const MARGENS_SIGNED_PATH_PREFIX = '/api/integrations/margens/';
const MARGENS_UNSIGNED_SEGMENTS = new Set(['credentials']);

export const isMargensSignedPath = (req: Request): boolean => {
  const path = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
  if (!path.startsWith(MARGENS_SIGNED_PATH_PREFIX)) {
    return false;
  }
  const segment = path.slice(MARGENS_SIGNED_PATH_PREFIX.length).split('/')[0] ?? '';
  return segment.length > 0 && !MARGENS_UNSIGNED_SEGMENTS.has(segment);
};

/** Para o limiter global de /api: requisição do Margens com assinatura válida tem limite próprio, na rota. */
export const isAuthenticatedMargensRequest = async (req: Request): Promise<boolean> => {
  if (!isMargensSignedPath(req)) {
    return false;
  }
  try {
    return (await authenticateMargensRequest(req)).ok;
  } catch {
    return false;
  }
};

declare global {
  namespace Express {
    interface Request {
      margensIntegration?: MargensRequestAuth;
    }
  }
}

const UNAUTHORIZED_BODY = { success: false, error: { code: 'UNAUTHORIZED', message: 'Não autorizado.' } } as const;

const respondRateLimited = (req: Request, res: Response, authenticated: boolean, max: number): void => {
  logger.warn('integrations.margens.rate_limited', {
    authenticated,
    limit: max,
    windowMs: RATE_LIMIT_WINDOW_MS,
    path: (req.originalUrl ?? '').split('?')[0],
  });
  res.setHeader('Retry-After', Math.ceil(RATE_LIMIT_WINDOW_MS / 1000).toString());
  res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Muitas requisições. Tente de novo em instantes.' } });
};

export const requireMargensSignature = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const result = await authenticateMargensRequest(req);
  if (result.ok) {
    req.margensIntegration = result.auth;
    next();
    return;
  }
  if (result.reason === 'rate_limited') {
    respondRateLimited(req, res, false, UNAUTHENTICATED_MAX_REQUESTS);
    return;
  }
  if (result.reason === 'not_configured') {
    // Igual para qualquer chamador (não depende da chave enviada): o recurso está desligado neste servidor.
    logger.warn('integrations.margens.auth.not_configured', { path: (req.originalUrl ?? '').split('?')[0] });
    res.status(503).json({
      success: false,
      error: { code: 'INTEGRATION_NOT_CONFIGURED', message: 'Integração indisponível neste servidor.' },
    });
    return;
  }
  logger.warn('integrations.margens.auth.rejected', {
    reason: result.reason,
    method: req.method,
    path: (req.originalUrl ?? '').split('?')[0],
    keyId: readHeader(req, HEADER_KEY_ID)?.slice(0, 80) ?? null,
    ip: req.ip ?? null,
  });
  res.status(401).json(UNAUTHORIZED_BODY);
};

/**
 * Com assinatura válida, por credencial: cada POST carrega até 100 eventos, então 300 requisições em 10 s já são
 * 30 mil eventos — folga para reenvio de fila acumulada, e ainda uma válvula contra um emissor descontrolado.
 */
const AUTHENTICATED_MAX_REQUESTS = 300;

const authenticatedKeyId = async (req: Request): Promise<string | null> => {
  try {
    const result = await authenticateMargensRequest(req);
    return result.ok ? result.auth.keyId : null;
  } catch {
    return null;
  }
};

/**
 * Limite de taxa das rotas assinadas, no padrão do webhook do broker (janela de 10 s; cada requisição conta em UM
 * dos dois limites): sem assinatura válida, 60 por IP; com assinatura válida, 300 por credencial.
 *
 * O limite por IP é aplicado ANTES da leitura da credencial (ver `authenticateMargensRequest`): a requisição de um
 * IP que já esgotou as 60 falhas da janela recebe 429 sem custar nada ao banco.
 */
export const createMargensRateLimiter = (): RequestHandler => {
  failureThrottle = createFailureThrottle();
  knownKeys = null;

  const authenticatedLimiter = rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: AUTHENTICATED_MAX_REQUESTS,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator: async (req: Request) => `margens:${(await authenticatedKeyId(req)) ?? 'anonymous'}`,
    handler: (req: Request, res: Response) => respondRateLimited(req, res, true, AUTHENTICATED_MAX_REQUESTS),
  });

  return (req, res, next) => {
    authenticateMargensRequest(req).then((result) => {
      if (result.ok) {
        authenticatedLimiter(req, res, next);
        return;
      }
      if (result.reason === 'rate_limited') {
        respondRateLimited(req, res, false, UNAUTHENTICATED_MAX_REQUESTS);
        return;
      }
      // Demais falhas: `requireMargensSignature` responde (401 ou 503); a falha já contou para o IP.
      next();
    }, next);
  };
};

export const MARGENS_RATE_LIMITS = {
  windowMs: RATE_LIMIT_WINDOW_MS,
  unauthenticatedMax: UNAUTHENTICATED_MAX_REQUESTS,
  authenticatedMax: AUTHENTICATED_MAX_REQUESTS,
} as const;

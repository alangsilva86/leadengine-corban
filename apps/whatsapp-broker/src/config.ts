import path from 'node:path';
import { z } from 'zod';

import { parseMediaHostRule } from './media/outbound.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const optionalString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  });

const booleanFlag = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      const normalized = value?.trim().toLowerCase();
      if (!normalized) return fallback;
      if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
      if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
      ctx.addIssue({ code: 'custom', message: `valor booleano inválido: "${value}"` });
      return z.NEVER;
    });

const logLevel = (fallback: (typeof LOG_LEVELS)[number]) =>
  z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() || fallback)
    .pipe(z.enum(LOG_LEVELS));

const httpUrl = optionalString.refine(
  (value) => {
    if (value === undefined) return true;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  },
  { message: 'precisa ser uma URL http(s) absoluta' },
);

/** BROKER_MEDIA_ALLOWED_HOSTS: mesmo formato de WHATSAPP_MEDIA_ALLOWED_HOSTS na API (`host`, `host:porta`, URL, `*.dominio`). */
const hostList = optionalString.transform((value, ctx) => {
  if (value === undefined) return null;
  const hosts = value
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const invalid = hosts.filter((host) => parseMediaHostRule(host) === null);
  if (invalid.length > 0) {
    ctx.addIssue({ code: 'custom', message: `hosts inválidos: ${invalid.join(', ')} (use "cdn.exemplo.com" ou "*.exemplo.com")` });
    return z.NEVER;
  }
  return hosts.length > 0 ? hosts : null;
});

const EnvSchema = z.object({
  NODE_ENV: optionalString,
  PORT: z.coerce.number().int().min(1).max(65_535).default(4100),
  HOST: optionalString,
  BROKER_API_KEY: optionalString.refine((value) => value !== undefined, {
    message: 'é obrigatória (mesmo valor de WHATSAPP_BROKER_API_KEY na API)',
  }),
  BROKER_DATA_DIR: optionalString,
  BROKER_WEBHOOK_URL: httpUrl,
  BROKER_WEBHOOK_API_KEY: optionalString,
  BROKER_WEBHOOK_HMAC_SECRET: optionalString,
  BROKER_FORWARD_GROUPS: booleanFlag(false),
  BROKER_FORWARD_HISTORY: booleanFlag(false),
  BROKER_BROWSER_NAME: optionalString,
  BROKER_LOG_LEVEL: logLevel('info'),
  BROKER_BAILEYS_LOG_LEVEL: logLevel('warn'),
  BROKER_MEDIA_ALLOWED_HOSTS: hostList,
  BROKER_WA_VERSION: optionalString.refine((value) => value === undefined || /^\d+\.\d+\.\d+$/.test(value), {
    message: 'formato esperado: 2.3000.1234567890',
  }),
});

export type BrokerConfig = {
  nodeEnv: string;
  port: number;
  host: string;
  apiKey: string;
  dataDir: string;
  webhook: {
    /** URL usada quando a instância não tem `webhookUrl` próprio (normalmente a API envia no create). */
    defaultUrl: string | null;
    /** Enviado em `x-api-key`. Sem BROKER_WEBHOOK_API_KEY usa BROKER_API_KEY, como a API faz do lado dela. */
    apiKey: string;
    hmacSecret: string | null;
  };
  forwardGroups: boolean;
  forwardHistory: boolean;
  browserName: string;
  logLevel: (typeof LOG_LEVELS)[number];
  baileysLogLevel: (typeof LOG_LEVELS)[number];
  /** Versão do WhatsApp Web fixada via BROKER_WA_VERSION (senão é descoberta no boot). */
  waVersion: [number, number, number] | null;
  /** Download de `media.url` no send-media (ver src/media/outbound.ts). */
  media: {
    /** `http:` só fora de produção. */
    allowHttp: boolean;
    /** BROKER_MEDIA_ALLOWED_HOSTS (minúsculos); `null` = qualquer host público. Fora de produção, host listado sem curinga pode ser interno. */
    allowedHosts: string[] | null;
  };
};

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Configuração inválida do broker:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): BrokerConfig => {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`));
  }

  const values = parsed.data;
  const nodeEnv = values.NODE_ENV?.toLowerCase() ?? 'development';

  // A API exige assinatura com NODE_ENV=production (webhook-controller.ts): sem o segredo, todo webhook levaria
  // 401 e seria descartado (mensagens recebidas e acks perdidos). Melhor não subir.
  if (nodeEnv === 'production' && !values.BROKER_WEBHOOK_HMAC_SECRET) {
    throw new ConfigError([
      'BROKER_WEBHOOK_HMAC_SECRET: é obrigatória com NODE_ENV=production (mesmo valor de WHATSAPP_WEBHOOK_HMAC_SECRET na API)',
    ]);
  }

  const apiKey = values.BROKER_API_KEY as string;

  return {
    nodeEnv,
    port: values.PORT,
    host: values.HOST ?? '0.0.0.0',
    apiKey,
    dataDir: path.resolve(cwd, values.BROKER_DATA_DIR ?? './data'),
    webhook: {
      defaultUrl: values.BROKER_WEBHOOK_URL ?? null,
      apiKey: values.BROKER_WEBHOOK_API_KEY ?? apiKey,
      hmacSecret: values.BROKER_WEBHOOK_HMAC_SECRET ?? null,
    },
    forwardGroups: values.BROKER_FORWARD_GROUPS,
    forwardHistory: values.BROKER_FORWARD_HISTORY,
    browserName: values.BROKER_BROWSER_NAME ?? 'LeadEngine',
    logLevel: values.BROKER_LOG_LEVEL,
    baileysLogLevel: values.BROKER_BAILEYS_LOG_LEVEL,
    waVersion: values.BROKER_WA_VERSION
      ? (values.BROKER_WA_VERSION.split('.').map(Number) as [number, number, number])
      : null,
    media: {
      allowHttp: nodeEnv !== 'production',
      allowedHosts: values.BROKER_MEDIA_ALLOWED_HOSTS,
    },
  };
};

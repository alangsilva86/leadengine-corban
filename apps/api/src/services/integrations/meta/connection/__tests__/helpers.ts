import { Prisma, type MetaAsset, type MetaAuthorization } from '@prisma/client';

import type { MetaConfig } from '../../../../../config/meta';
import type { GraphFetch } from '../../graph-client';

/** Ambiente da Meta para os testes (o segredo do app assina state/signed_request e o appsecret_proof). */
export const META_TEST_ENV = {
  META_APP_ID: '111222333',
  META_APP_SECRET: 'segredo-do-app-de-teste',
  META_LOGIN_CONFIG_ID_MESSAGING: 'cfg-msg',
  META_LOGIN_CONFIG_ID_LEADS: 'cfg-leads',
  API_PUBLIC_URL: 'https://api.exemplo.com.br',
  FRONTEND_URL: 'https://app.exemplo.com.br,https://outro.exemplo.com.br',
  INTEGRATION_CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
} as const;

export const TEST_META_CONFIG: MetaConfig = {
  appId: META_TEST_ENV.META_APP_ID,
  appSecret: META_TEST_ENV.META_APP_SECRET,
  graphVersion: 'v27.0',
  loginConfigIds: { messaging: 'cfg-msg', leads: 'cfg-leads' },
  webhookVerifyToken: null,
  oauthRedirectUri: 'https://api.exemplo.com.br/api/integrations/meta/oauth/callback',
  webOrigin: 'https://app.exemplo.com.br',
  humanAgentEnabled: false,
};

export const applyMetaEnv = () => {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(META_TEST_ENV)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Prisma em memória (só o que a conexão com a Meta usa)
// ---------------------------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

export type FakeMetaDb = {
  metaAssets: MetaAsset[];
  metaAuthorizations: MetaAuthorization[];
  users: Array<{ id: string; tenantId: string; name: string }>;
  queues: Array<{ id: string; tenantId: string }>;
  socialIdentities: Array<{ id: string; scopedId: string; tenantId: string }>;
};

export const createFakeMetaDb = (): FakeMetaDb => ({
  metaAssets: [],
  metaAuthorizations: [],
  users: [],
  queues: [],
  socialIdentities: [],
});

const compare = (left: unknown, right: unknown) => {
  const l = left instanceof Date ? left.getTime() : (left as number);
  const r = right instanceof Date ? right.getTime() : (right as number);
  return l - r;
};

const matchValue = (actual: unknown, condition: unknown): boolean => {
  if (condition === null) return actual === null || actual === undefined;
  if (condition instanceof Date) return actual instanceof Date && actual.getTime() === condition.getTime();
  if (typeof condition === 'object' && !Array.isArray(condition)) {
    const ops = condition as Record<string, unknown>;
    if ('in' in ops && !(ops.in as unknown[]).includes(actual)) return false;
    if ('not' in ops && matchValue(actual, ops.not)) return false;
    if ('lt' in ops && !(actual !== null && actual !== undefined && compare(actual, ops.lt) < 0)) return false;
    if ('gt' in ops && !(actual !== null && actual !== undefined && compare(actual, ops.gt) > 0)) return false;
    return true;
  }
  return actual === condition;
};

export const matchWhere = (row: Row, where: Row | undefined): boolean => {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((item) => matchWhere(row, item));
    if (key === 'AND') return (condition as Row[]).every((item) => matchWhere(row, item));
    return matchValue(row[key], condition);
  });
};

const pick = <T extends Row>(row: T, select?: Record<string, boolean>) =>
  select ? (Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]])) as T) : { ...row };

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${(sequence += 1)}`;

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

export const createFakeMetaPrisma = (db: FakeMetaDb) => {
  const findAsset = (where: Row) => {
    if (where.kind_externalId) {
      const key = where.kind_externalId as { kind: string; externalId: string };
      return db.metaAssets.find((asset) => asset.kind === key.kind && asset.externalId === key.externalId) ?? null;
    }
    return db.metaAssets.find((asset) => matchWhere(asset as unknown as Row, where)) ?? null;
  };

  return {
    metaAsset: {
      findUnique: async ({ where }: { where: Row }) => {
        const found = findAsset(where);
        return found ? { ...found } : null;
      },
      findFirst: async ({ where }: { where: Row }) => {
        const found = db.metaAssets.find((asset) => matchWhere(asset as unknown as Row, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where, select, take }: { where?: Row; select?: Record<string, boolean>; take?: number } = {}) =>
        db.metaAssets
          .filter((asset) => matchWhere(asset as unknown as Row, where))
          .slice(0, take ?? Infinity)
          .map((asset) => pick(asset as unknown as Row, select)),
      create: async ({ data }: { data: Row }) => {
        if (db.metaAssets.some((asset) => asset.kind === data.kind && asset.externalId === data.externalId)) {
          throw uniqueViolation();
        }
        const now = new Date();
        const row = {
          id: nextId('asset'),
          username: null,
          pictureUrl: null,
          grantedScopes: [],
          messagingEnabled: false,
          leadsEnabled: false,
          queueId: null,
          status: 'ACTIVE',
          statusCode: null,
          statusDetail: null,
          statusChangedAt: null,
          lastCheckedAt: null,
          lastEventAt: null,
          connectedById: null,
          createdAt: now,
          updatedAt: now,
          ...data,
        } as unknown as MetaAsset;
        db.metaAssets.push(row);
        return { ...row };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = findAsset(where);
        if (!row) throw new Error('not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
      delete: async ({ where }: { where: Row }) => {
        const row = findAsset(where);
        if (!row) throw new Error('not found');
        db.metaAssets.splice(db.metaAssets.indexOf(row), 1);
        return { ...row };
      },
      deleteMany: async ({ where }: { where: Row }) => {
        const before = db.metaAssets.length;
        db.metaAssets = db.metaAssets.filter((asset) => !matchWhere(asset as unknown as Row, where));
        return { count: before - db.metaAssets.length };
      },
    },
    metaAuthorization: {
      create: async ({ data }: { data: Row }) => {
        const row = { id: nextId('auth'), consumedAt: null, createdAt: new Date(), clientBusinessId: null, ...data } as MetaAuthorization;
        db.metaAuthorizations.push(row);
        return { ...row };
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const found = db.metaAuthorizations.find((row) => row.id === where.id);
        return found ? { ...found } : null;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = db.metaAuthorizations.filter((row) => matchWhere(row as unknown as Row, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
      deleteMany: async ({ where }: { where: Row }) => {
        const before = db.metaAuthorizations.length;
        db.metaAuthorizations = db.metaAuthorizations.filter((row) => !matchWhere(row as unknown as Row, where));
        return { count: before - db.metaAuthorizations.length };
      },
    },
    user: {
      findMany: async ({ where, select }: { where?: Row; select?: Record<string, boolean> }) =>
        db.users.filter((user) => matchWhere(user, where)).map((user) => pick(user, select)),
    },
    queue: {
      findMany: async ({ where, select }: { where?: Row; select?: Record<string, boolean> }) =>
        db.queues.filter((queue) => matchWhere(queue, where)).map((queue) => pick(queue, select)),
    },
    contactSocialIdentity: {
      deleteMany: async ({ where }: { where: Row }) => {
        const before = db.socialIdentities.length;
        db.socialIdentities = db.socialIdentities.filter((row) => !matchWhere(row, where));
        return { count: before - db.socialIdentities.length };
      },
    },
  };
};

export type FakeMetaPrisma = ReturnType<typeof createFakeMetaPrisma>;

// ---------------------------------------------------------------------------------------------------------------
// Graph API falsa
// ---------------------------------------------------------------------------------------------------------------

export type GraphCall = { method: string; path: string; query: Record<string, string>; body: unknown };

type GraphReply = { status?: number; body: unknown };
type GraphHandler = ((call: GraphCall) => GraphReply | unknown) | GraphReply | Record<string, unknown>;

export const graphError = (code: number, message: string, subcode?: number, status = 400): GraphReply => ({
  status,
  body: { error: { message, type: 'OAuthException', code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: 'trace' } },
});

/**
 * `routes` por "MÉTODO caminho" (sem a versão), ex.: "GET me/accounts", "POST 123/subscribed_apps". Valor fixo ou
 * função da chamada; o corpo direto ou `{ status, body }`. Sem rota → 404 com erro da Graph (código 100).
 */
export const createFakeGraph = (routes: Record<string, GraphHandler>) => {
  const calls: GraphCall[] = [];
  const fetchImpl: GraphFetch = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v\d+\.\d+\//, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const query = Object.fromEntries(url.searchParams.entries());
    const call: GraphCall = { method, path, query, body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const handler = routes[`${method} ${path}`];
    const reply: GraphReply = handler
      ? (() => {
          const result = typeof handler === 'function' ? handler(call) : handler;
          return result && typeof result === 'object' && 'body' in (result as Row) ? (result as GraphReply) : { body: result };
        })()
      : graphError(100, `rota falsa ausente: ${method} ${path}`, undefined, 404);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
};

export const pageFixture = (
  id: string,
  options: { tasks?: string[] | null; ig?: { id: string; username: string } | null; token?: string | null; name?: string } = {}
) => ({
  id,
  name: options.name ?? `Página ${id}`,
  category: 'Serviços financeiros',
  picture: { data: { url: `https://cdn.exemplo/${id}.jpg` } },
  ...(options.tasks === null ? {} : { tasks: options.tasks ?? ['MANAGE', 'MESSAGING', 'ADVERTISE'] }),
  ...(options.token === null ? {} : { access_token: options.token ?? `page-token-${id}` }),
  ...(options.ig
    ? {
        instagram_business_account: {
          id: options.ig.id,
          username: options.ig.username,
          name: `IG ${options.ig.username}`,
          profile_picture_url: `https://cdn.exemplo/ig-${options.ig.id}.jpg`,
        },
      }
    : {}),
});

export const ourSubscription = (fields: string[]) => ({ data: [{ id: META_TEST_ENV.META_APP_ID, name: 'LeadEngine', subscribed_fields: fields }] });

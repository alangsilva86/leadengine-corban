import { randomUUID } from 'node:crypto';

/**
 * Prisma em memória para os testes do Lead Ads: só o que o módulo usa, com unicidade (P2002 como o banco),
 * `increment`, `upsert`, `createMany({ skipDuplicates })` e `$transaction` com rollback.
 */

type Row = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

const same = (a: unknown, b: unknown): boolean => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
};

const rank = (value: unknown): number => (value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Number.NaN);

const matchesValue = (value: unknown, condition: unknown): boolean => {
  if (condition === undefined) return true;
  if (isPlainObject(condition)) {
    if ('in' in condition) return (condition.in as unknown[]).some((candidate) => same(value, candidate));
    if ('not' in condition) return !same(value, condition.not);
    if ('gt' in condition && !(rank(value) > rank(condition.gt))) return false;
    if ('gte' in condition && !(rank(value) >= rank(condition.gte))) return false;
    if ('lt' in condition && !(rank(value) < rank(condition.lt))) return false;
    if ('lte' in condition && !(rank(value) <= rank(condition.lte))) return false;
    return true;
  }
  return same(value, condition);
};

const matchesWhere = (row: Row, where: Row | undefined): boolean =>
  Object.entries(where ?? {}).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((branch) => matchesWhere(row, branch));
    if (key === 'AND') return (condition as Row[]).every((branch) => matchesWhere(row, branch));
    return matchesValue(row[key], condition);
  });

const flattenUnique = (where: Row): Row =>
  Object.entries(where).reduce<Row>(
    (flat, [key, value]) =>
      isPlainObject(value) && !('in' in value) && !('not' in value) && !('lt' in value) ? { ...flat, ...value } : { ...flat, [key]: value },
    {}
  );

const sortRows = (rows: Row[], orderBy: unknown): Row[] => {
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy])
    .filter(isPlainObject)
    .map((entry) => Object.entries(entry)[0])
    .filter((entry): entry is [string, unknown] => entry !== undefined);
  if (keys.length === 0) return rows;
  const compare = (a: unknown, b: unknown): number =>
    typeof a === 'string' && typeof b === 'string' ? a.localeCompare(b) : (Number.isNaN(rank(a)) ? 0 : rank(a)) - (Number.isNaN(rank(b)) ? 0 : rank(b));
  return [...rows].sort((a, b) => {
    for (const [field, direction] of keys) {
      const result = compare(a[field], b[field]);
      if (result !== 0) return direction === 'desc' ? -result : result;
    }
    return 0;
  });
};

export const TABLES = [
  'metaAssets',
  'metaLeadForms',
  'metaLeadIntakes',
  'contacts',
  'contactPhones',
  'contactEmails',
  'leads',
  'leadActivities',
  'consents',
  'integrationStates',
  'users',
  'userQueues',
  'queues',
] as const;

export type FakeDb = Record<(typeof TABLES)[number], Row[]>;

export const createFakeDb = (): FakeDb => Object.fromEntries(TABLES.map((name) => [name, [] as Row[]])) as FakeDb;

type TableSpec = { rows: keyof FakeDb; defaults?: () => Row; unique?: string[][]; primaryKey?: string };

const SPECS: Record<string, TableSpec> = {
  metaAsset: {
    rows: 'metaAssets',
    defaults: () => ({ status: 'ACTIVE', statusCode: null, queueId: null, leadsEnabled: true, messagingEnabled: false, grantedScopes: [] }),
    unique: [['kind', 'externalId']],
  },
  metaLeadForm: {
    rows: 'metaLeadForms',
    defaults: () => ({
      locale: null,
      questions: [],
      enabled: false,
      fieldMapping: {},
      queueId: null,
      ownerStrategy: 'ROUND_ROBIN',
      ownerId: null,
      tags: [],
      recordConsent: true,
      leadsCount: 0,
      lastLeadAt: null,
      backfilledAt: null,
      lastSyncedAt: null,
    }),
    unique: [['formId']],
  },
  metaLeadIntake: {
    rows: 'metaLeadIntakes',
    defaults: () => ({
      adId: null,
      adName: null,
      adsetId: null,
      campaignId: null,
      campaignName: null,
      platform: null,
      isOrganic: null,
      isTest: false,
      answers: null,
      status: 'PENDING',
      errorCode: null,
      errorDetail: null,
      contactId: null,
      leadId: null,
      matchedExisting: false,
      attempts: 0,
      processedAt: null,
    }),
    unique: [['leadgenId']],
  },
  contact: {
    rows: 'contacts',
    defaults: () => ({
      displayName: null,
      firstName: null,
      lastName: null,
      primaryPhone: null,
      primaryEmail: null,
      document: null,
      birthDate: null,
      ownerId: null,
      customFields: {},
      metadata: {},
    }),
    unique: [
      ['tenantId', 'primaryPhone'],
      ['tenantId', 'primaryEmail'],
    ],
  },
  contactPhone: { rows: 'contactPhones', defaults: () => ({ type: null, label: null, isPrimary: false }), unique: [['tenantId', 'phoneNumber']] },
  contactEmail: { rows: 'contactEmails', defaults: () => ({ type: null, label: null, isPrimary: false }), unique: [['tenantId', 'email']] },
  lead: { rows: 'leads', defaults: () => ({ userId: null, tags: [], customFields: {}, stage: 'novo', status: 'NEW' }), unique: [['tenantId', 'contactId']] },
  leadActivity: { rows: 'leadActivities', defaults: () => ({ userId: null, description: null, metadata: {} }) },
  contactConsent: { rows: 'consents', defaults: () => ({ consentVersion: null, evidenceUrl: null, recordedById: null, revokedAt: null }) },
  integrationState: { rows: 'integrationStates', unique: [['key']], primaryKey: 'key' },
  user: { rows: 'users', defaults: () => ({ isActive: true, role: 'AGENT' }) },
  userQueue: { rows: 'userQueues', unique: [['userId', 'queueId']] },
  queue: { rows: 'queues', defaults: () => ({ isActive: true }) },
};

export class UniqueViolation extends Error {
  public readonly code = 'P2002';
  constructor(public readonly meta: { target: string[] }) {
    super(`Unique constraint failed on (${meta.target.join(', ')})`);
  }
}

class RecordNotFound extends Error {
  public readonly code = 'P2025';
}

/** `{ increment: n }` e `{ relação: { connect: { id } } }` como o Prisma. */
const applyData = (row: Row, data: Row): Row => {
  const next: Row = { ...row };
  for (const [key, value] of Object.entries(data)) {
    if (isPlainObject(value) && 'increment' in value) next[key] = Number(row[key] ?? 0) + Number(value.increment);
    else if (isPlainObject(value) && isPlainObject(value.connect)) next[`${key}Id`] = value.connect.id;
    else next[key] = value;
  }
  return next;
};

type Hook = () => void | Promise<void>;

const buildTable = (db: FakeDb, model: string, spec: TableSpec) => {
  const rows = () => db[spec.rows];

  const assertUnique = (candidate: Row, self?: Row) => {
    for (const columns of spec.unique ?? []) {
      if (columns.some((column) => candidate[column] === null || candidate[column] === undefined)) continue;
      const clash = rows().find((row) => row !== self && columns.every((column) => same(row[column], candidate[column])));
      if (clash) throw new UniqueViolation({ target: columns });
    }
  };

  const newRow = (data: Row): Row => {
    const now = new Date();
    return { ...(spec.primaryKey ? {} : { id: randomUUID() }), createdAt: now, updatedAt: now, ...(spec.defaults?.() ?? {}), ...applyData({}, data) };
  };

  const findMany = async (args: { where?: Row; orderBy?: unknown; take?: number } = {}) => {
    const filtered = sortRows(
      rows().filter((row) => matchesWhere(row, args.where)),
      args.orderBy
    );
    return filtered.slice(0, args.take ?? undefined).map((row) => ({ ...row }));
  };

  const findUniqueRow = (where: Row) => rows().find((candidate) => matchesWhere(candidate, flattenUnique(where)));

  const update = async (args: { where: Row; data: Row }) => {
    const row = findUniqueRow(args.where);
    if (!row) throw new RecordNotFound(`${model} not found`);
    const next = applyData(row, args.data);
    assertUnique(next, row);
    Object.assign(row, next, { updatedAt: new Date() });
    return { ...row };
  };

  const create = async (args: { data: Row }) => {
    const row = newRow(args.data);
    assertUnique(row);
    rows().push(row);
    return { ...row };
  };

  return {
    findFirst: async (args: { where?: Row; orderBy?: unknown } = {}) => (await findMany({ ...args, take: 1 }))[0] ?? null,
    findUnique: async (args: { where: Row }) => {
      const row = findUniqueRow(args.where);
      return row ? { ...row } : null;
    },
    findMany,
    count: async (args: { where?: Row } = {}) => rows().filter((row) => matchesWhere(row, args.where)).length,
    create,
    update,
    upsert: async (args: { where: Row; create: Row; update: Row }) =>
      findUniqueRow(args.where) ? update({ where: args.where, data: args.update }) : create({ data: args.create }),
    createMany: async (args: { data: Row[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const data of args.data) {
        const row = newRow(data);
        try {
          assertUnique(row);
        } catch (error) {
          if (args.skipDuplicates && error instanceof UniqueViolation) continue;
          throw error;
        }
        rows().push(row);
        count += 1;
      }
      return { count };
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      const matched = rows().filter((row) => matchesWhere(row, args.where));
      for (const row of matched) {
        const next = applyData(row, args.data);
        assertUnique(next, row);
        Object.assign(row, next, { updatedAt: new Date() });
      }
      return { count: matched.length };
    },
  };
};

export type FakePrisma = Record<string, ReturnType<typeof buildTable>> & {
  $transaction: <T>(fn: (tx: FakePrisma) => Promise<T>) => Promise<T>;
  $queryRaw: (...args: unknown[]) => Promise<unknown[]>;
  /** Roda `hook` antes da próxima chamada de `model.operation` (uma vez): simula outra escrita concorrente. */
  beforeNext: (model: string, operation: string, hook: Hook) => void;
  /** Roda `hook` depois do próximo rollback: escrita de OUTRA transação, já confirmada, que o rollback não desfaz. */
  afterNextRollback: (hook: () => void) => void;
};

export const createFakePrisma = (db: FakeDb): FakePrisma => {
  const hooks = new Map<string, Hook>();
  let rollbackHook: (() => void) | null = null;
  const client = {} as FakePrisma;
  for (const [model, spec] of Object.entries(SPECS)) {
    const table = buildTable(db, model, spec) as Record<string, (...args: never[]) => Promise<unknown>>;
    for (const operation of Object.keys(table)) {
      const original = table[operation]!;
      table[operation] = (async (...args: never[]) => {
        const key = `${model}.${operation}`;
        const hook = hooks.get(key);
        if (hook) {
          hooks.delete(key);
          await hook();
        }
        return original(...args);
      }) as typeof original;
    }
    (client as Record<string, unknown>)[model] = table;
  }
  client.$queryRaw = async () => [{ ok: 1 }];
  client.$transaction = async (fn) => {
    const snapshot = structuredClone(db);
    try {
      return await fn(client);
    } catch (error) {
      for (const name of TABLES) db[name].splice(0, db[name].length, ...snapshot[name]);
      const hook = rollbackHook;
      rollbackHook = null;
      hook?.();
      throw error;
    }
  };
  client.beforeNext = (model, operation, hook) => {
    hooks.set(`${model}.${operation}`, hook);
  };
  client.afterNextRollback = (hook) => {
    rollbackHook = hook;
  };
  return client;
};

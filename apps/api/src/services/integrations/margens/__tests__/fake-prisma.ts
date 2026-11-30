import { randomUUID } from 'node:crypto';

/**
 * Prisma em memória para os testes da integração Margens. Cobre só o que a integração usa, mas com o que importa
 * para as regras: unicidade (erro P2002, como o banco) e `$transaction` com rollback de verdade — é assim que os
 * testes provam que um evento com falha não deixa nada pela metade nem derruba os outros.
 */

type Row = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

const same = (a: unknown, b: unknown): boolean => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
};

/** Valor comparável de datas, números e bigint (o `seq` da fila de retorno). */
const rank = (value: unknown): number =>
  value instanceof Date ? value.getTime() : typeof value === 'number' || typeof value === 'bigint' ? Number(value) : Number.NaN;

const matchesValue = (value: unknown, condition: unknown): boolean => {
  if (condition === undefined) return true;
  if (isPlainObject(condition)) {
    if ('in' in condition) return (condition.in as unknown[]).some((candidate) => same(value, candidate));
    if ('not' in condition) return !same(value, condition.not);
    const time = rank(value);
    const toTime = (v: unknown) => rank(v);
    if ('gt' in condition && !(time > toTime(condition.gt))) return false;
    if ('gte' in condition && !(time >= toTime(condition.gte))) return false;
    if ('lt' in condition && !(time < toTime(condition.lt))) return false;
    if ('lte' in condition && !(time <= toTime(condition.lte))) return false;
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

/** `where` de findUnique/update: `{ id }` ou `{ chaveComposta: { a, b } }` (mais filtros extras, como tenantId). */
const flattenUnique = (where: Row): Row =>
  Object.entries(where).reduce<Row>((flat, [key, value]) => (isPlainObject(value) && !('in' in value) && !('not' in value) ? { ...flat, ...value } : { ...flat, [key]: value }), {});

/** `orderBy` como objeto ou lista de objetos (desempate), em datas, números, bigint e texto. */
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
  'tenants',
  'credentials',
  'contacts',
  'contactPhones',
  'contactEmails',
  'vinculos',
  'margins',
  'leads',
  'leadActivities',
  'consents',
  'suppressions',
  'outreachEvents',
  'processedEvents',
  'tickets',
  'messages',
  'feedbackEvents',
  'rateTables',
  'simulations',
] as const;

export type FakeDb = Record<(typeof TABLES)[number], Row[]>;

export const createFakeDb = (): FakeDb => Object.fromEntries(TABLES.map((name) => [name, [] as Row[]])) as FakeDb;

type TableSpec = {
  rows: keyof FakeDb;
  defaults?: () => Row;
  /** Conjuntos de colunas únicas (valores nulos não colidem, como no PostgreSQL). */
  unique?: string[][];
  timestamps?: boolean;
};

const SPECS: Record<string, TableSpec> = {
  tenant: { rows: 'tenants', defaults: () => ({ isActive: true, settings: {} }) },
  integrationCredential: {
    rows: 'credentials',
    defaults: () => ({ provider: 'margens', createdById: null, revokedAt: null, revokedById: null, lastUsedAt: null }),
    unique: [['keyId']],
  },
  contact: {
    rows: 'contacts',
    defaults: () => ({
      displayName: null,
      primaryPhone: null,
      primaryEmail: null,
      document: null,
      isBlocked: false,
      deceasedAt: null,
      notes: null,
      customFields: {},
      metadata: {},
    }),
    unique: [
      ['tenantId', 'primaryPhone'],
      ['tenantId', 'primaryEmail'],
    ],
    timestamps: true,
  },
  contactPhone: { rows: 'contactPhones', defaults: () => ({ type: null, label: null, waId: null, isPrimary: false }), unique: [['tenantId', 'phoneNumber']], timestamps: true },
  contactEmail: { rows: 'contactEmails', defaults: () => ({ type: null, label: null, isPrimary: false }), unique: [['tenantId', 'email']], timestamps: true },
  contactVinculo: {
    rows: 'vinculos',
    defaults: () => ({
      source: 'margens',
      cpfMasked: null,
      personKey: null,
      bondType: null,
      situation: null,
      admissionDate: null,
      lotacao: null,
      handedOffAt: null,
      contactsSource: null,
      contactsEnrichedAt: null,
      contactsExpiresAt: null,
      contactsExpiredAt: null,
      suppressedAt: null,
      suppressionReason: null,
      refreshRequestedAt: null,
      metadata: {},
    }),
    unique: [['tenantId', 'source', 'externalId']],
    timestamps: true,
  },
  contactVinculoMargin: {
    rows: 'margins',
    defaults: () => ({ totalCents: null, reservedCents: null, availableCents: null, referencePeriod: null }),
    unique: [['vinculoId', 'product']],
    timestamps: true,
  },
  lead: {
    rows: 'leads',
    defaults: () => ({
      stage: 'novo',
      status: 'NEW',
      notes: null,
      tags: [],
      customFields: {},
      lostReason: null,
      actualCloseDate: null,
      dealProduct: null,
      dealInstallmentCents: null,
      dealReleasedCents: null,
      dealTermMonths: null,
      dealBank: null,
    }),
    unique: [['tenantId', 'contactId']],
    timestamps: true,
  },
  integrationFeedbackEvent: {
    rows: 'feedbackEvents',
    defaults: () => ({ provider: 'margens', seq: null, contactId: null, ref: null }),
    unique: [['id'], ['tenantId', 'provider', 'seq'], ['tenantId', 'provider', 'type', 'ref']],
  },
  creditRateTable: { rows: 'rateTables', defaults: () => ({ bank: null, isActive: true, createdById: null, updatedById: null }), unique: [['tenantId', 'name']], timestamps: true },
  creditSimulation: { rows: 'simulations', defaults: () => ({ leadId: null, marginStale: false, rateTableId: null, rateTableName: null, bank: null, createdById: null }) },
  leadActivity: { rows: 'leadActivities', defaults: () => ({ userId: null, description: null, metadata: {} }) },
  contactConsent: { rows: 'consents', defaults: () => ({ consentVersion: null, evidenceUrl: null, recordedById: null, revokedAt: null }) },
  suppressionEntry: { rows: 'suppressions', defaults: () => ({ source: null, createdById: null, expiresAt: null }), unique: [['tenantId', 'phoneHash', 'reason']] },
  outreachEvent: { rows: 'outreachEvents', defaults: () => ({ contactId: null, instanceId: null, messageId: null, code: null, details: {} }) },
  processedIntegrationEvent: { rows: 'processedEvents', defaults: () => ({ cursor: null, payload: null }), unique: [['id']] },
  ticket: { rows: 'tickets', defaults: () => ({ metadata: {} }) },
  message: { rows: 'messages', defaults: () => ({ metadata: {} }) },
};

class UniqueViolation extends Error {
  public readonly code = 'P2002';
  constructor(public readonly meta: { target: string[] }) {
    super(`Unique constraint failed on (${meta.target.join(', ')})`);
  }
}

class RecordNotFound extends Error {
  public readonly code = 'P2025';
}

const buildTable = (db: FakeDb, model: string, spec: TableSpec) => {
  const rows = () => db[spec.rows];

  const assertUnique = (candidate: Row, self?: Row) => {
    for (const columns of spec.unique ?? []) {
      if (columns.some((column) => candidate[column] === null || candidate[column] === undefined)) continue;
      const clash = rows().find((row) => row !== self && columns.every((column) => same(row[column], candidate[column])));
      if (clash) throw new UniqueViolation({ target: columns });
    }
  };

  const withIncludes = (row: Row, include: unknown): Row => {
    if (model === 'contactVinculo' && isPlainObject(include) && include.margins) {
      return { ...row, margins: db.margins.filter((margin) => margin.vinculoId === row.id) };
    }
    return row;
  };

  const findMany = async (args: { where?: Row; orderBy?: unknown; take?: number; skip?: number; include?: unknown } = {}) => {
    const filtered = sortRows(rows().filter((row) => matchesWhere(row, args.where)), args.orderBy);
    const page = filtered.slice(args.skip ?? 0, args.take !== undefined ? (args.skip ?? 0) + args.take : undefined);
    return page.map((row) => withIncludes(row, args.include));
  };

  const update = async (args: { where: Row; data: Row }) => {
    const row = rows().find((candidate) => matchesWhere(candidate, flattenUnique(args.where)));
    if (!row) throw new RecordNotFound(`${model} not found`);
    assertUnique({ ...row, ...args.data }, row);
    Object.assign(row, args.data, spec.timestamps ? { updatedAt: new Date() } : {});
    return row;
  };

  return {
    findFirst: async (args: { where?: Row; orderBy?: unknown; include?: unknown } = {}) => (await findMany(args))[0] ?? null,
    findUnique: async (args: { where: Row; include?: unknown }) => {
      const row = rows().find((candidate) => matchesWhere(candidate, flattenUnique(args.where)));
      return row ? withIncludes(row, args.include) : null;
    },
    findUniqueOrThrow: async (args: { where: Row }) => {
      const row = rows().find((candidate) => matchesWhere(candidate, flattenUnique(args.where)));
      if (!row) throw new RecordNotFound(`${model} not found`);
      return row;
    },
    findMany,
    count: async (args: { where?: Row } = {}) => rows().filter((row) => matchesWhere(row, args.where)).length,
    create: async (args: { data: Row }) => {
      const now = new Date();
      const row: Row = {
        id: randomUUID(),
        createdAt: now,
        ...(spec.timestamps ? { updatedAt: now } : {}),
        ...(spec.defaults?.() ?? {}),
        ...args.data,
      };
      assertUnique(row);
      rows().push(row);
      return row;
    },
    update,
    /** `skipDuplicates` = ON CONFLICT DO NOTHING: a linha que colide com um índice único é ignorada, sem erro. */
    createMany: async (args: { data: Row[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const data of args.data) {
        const row: Row = { id: randomUUID(), createdAt: new Date(), ...(spec.defaults?.() ?? {}), ...data };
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
    aggregate: async (args: { where?: Row; _max?: Record<string, boolean> }) => {
      const matched = rows().filter((row) => matchesWhere(row, args.where));
      const max = Object.fromEntries(
        Object.keys(args._max ?? {}).map((field) => [
          field,
          matched.reduce<unknown>((best, row) => (row[field] !== null && row[field] !== undefined && (best === null || rank(row[field]) > rank(best)) ? row[field] : best), null),
        ])
      );
      return { _max: max };
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      const matched = rows().filter((row) => matchesWhere(row, args.where));
      for (const row of matched) {
        assertUnique({ ...row, ...args.data }, row);
        Object.assign(row, args.data, spec.timestamps ? { updatedAt: new Date() } : {});
      }
      return { count: matched.length };
    },
    delete: async (args: { where: Row }) => {
      const all = rows();
      const index = all.findIndex((row) => matchesWhere(row, flattenUnique(args.where)));
      if (index < 0) throw new RecordNotFound(`${model} not found`);
      const [removed] = all.splice(index, 1);
      return removed;
    },
    deleteMany: async (args: { where?: Row } = {}) => {
      const all = rows();
      const keep = all.filter((row) => !matchesWhere(row, args.where));
      const count = all.length - keep.length;
      all.splice(0, all.length, ...keep);
      return { count };
    },
  };
};

export type FakePrisma = Record<string, ReturnType<typeof buildTable>> & {
  $transaction: <T>(fn: (tx: FakePrisma) => Promise<T>) => Promise<T>;
  $queryRaw: (...args: unknown[]) => Promise<unknown[]>;
  /** Só SAVEPOINT / RELEASE / ROLLBACK TO SAVEPOINT (com restauração de verdade, como o banco). */
  $executeRawUnsafe: (sql: string) => Promise<number>;
  /** Faz a próxima escrita em `model.operation` falhar (uma vez), para testar rollback. */
  failNext: (model: string, operation: string, error?: Error) => void;
};

export const createFakePrisma = (db: FakeDb): FakePrisma => {
  const failures = new Map<string, Error>();
  const client = {} as FakePrisma;
  for (const [model, spec] of Object.entries(SPECS)) {
    const table = buildTable(db, model, spec) as Record<string, (...args: never[]) => Promise<unknown>>;
    for (const operation of Object.keys(table)) {
      const original = table[operation]!;
      table[operation] = (async (...args: never[]) => {
        const key = `${model}.${operation}`;
        const failure = failures.get(key);
        if (failure) {
          failures.delete(key);
          throw failure;
        }
        return original(...args);
      }) as typeof original;
    }
    (client as Record<string, unknown>)[model] = table;
  }
  client.$queryRaw = async () => [{ ok: 1 }];
  const savepoints = new Map<string, FakeDb>();
  client.$executeRawUnsafe = async (sql) => {
    const [, command, name] = sql.match(/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) (\w+)$/) ?? [];
    if (!command || !name) throw new Error(`SQL não suportado pelo Prisma em memória: ${sql}`);
    if (command === 'SAVEPOINT') savepoints.set(name, structuredClone(db));
    if (command === 'ROLLBACK TO SAVEPOINT') {
      const snapshot = savepoints.get(name);
      if (!snapshot) throw new Error(`savepoint "${name}" não existe`);
      for (const table of TABLES) db[table].splice(0, db[table].length, ...snapshot[table]);
    }
    if (command === 'RELEASE SAVEPOINT') savepoints.delete(name);
    return 0;
  };
  // Modelos que a integração não usa (tags, tarefas, memórias…): tabela genérica vazia, criada sob demanda, para os
  // repositórios do storage que passam por eles.
  const extras = new Map<string, Row[]>();
  const withExtras = new Proxy(client, {
    get: (target, property, receiver) => {
      if (typeof property !== 'string' || property in target || property === 'then') {
        return Reflect.get(target, property, receiver);
      }
      if (!extras.has(property)) extras.set(property, []);
      const holder = { rows: extras.get(property)! } as unknown as FakeDb;
      return buildTable(holder, property, { rows: 'rows' as keyof FakeDb });
    },
  });
  client.$transaction = async (fn) => {
    const snapshot = structuredClone(db);
    try {
      return await fn(withExtras);
    } catch (error) {
      for (const name of TABLES) db[name].splice(0, db[name].length, ...snapshot[name]);
      throw error;
    }
  };
  client.failNext = (model, operation, error = new Error(`falha simulada em ${model}.${operation}`)) => {
    failures.set(`${model}.${operation}`, error);
  };
  return withExtras;
};

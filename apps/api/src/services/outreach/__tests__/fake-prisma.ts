/**
 * Prisma em memória, só com o que o motor de outreach usa. Os filtros imitam o Prisma para os formatos de `where`
 * usados em services/outreach (igualdade, { in }, { not: null }, { gt/gte/lte } em datas).
 */

type Row = Record<string, unknown>;

const matchesValue = (value: unknown, condition: unknown): boolean => {
  if (condition === undefined) return true;
  if (condition && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
    const c = condition as Record<string, unknown>;
    if ('in' in c) return (c.in as unknown[]).includes(value);
    if ('not' in c) return c.not === null ? value !== null && value !== undefined : value !== c.not;
    const time = value instanceof Date ? value.getTime() : Number.NaN;
    const toTime = (v: unknown) => (v instanceof Date ? v.getTime() : Number(v));
    if ('gt' in c && !(time > toTime(c.gt))) return false;
    if ('gte' in c && !(time >= toTime(c.gte))) return false;
    if ('lt' in c && !(time < toTime(c.lt))) return false;
    if ('lte' in c && !(time <= toTime(c.lte))) return false;
    return true;
  }
  return value === condition;
};

export const matchesWhere = (row: Row, where: Row | undefined): boolean =>
  Object.entries(where ?? {}).every(([key, condition]) => {
    if (key === 'AND' || key === 'OR' || key === 'metadata') return true;
    return matchesValue(row[key], condition);
  });

const sortRows = (rows: Row[], orderBy: unknown): Row[] => {
  const order = orderBy as { createdAt?: 'asc' | 'desc' } | undefined;
  if (!order?.createdAt) return rows;
  const sign = order.createdAt === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => sign * ((a.createdAt as Date).getTime() - (b.createdAt as Date).getTime()));
};

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}-${++idCounter}`;

export type FakeDb = {
  tenants: Row[];
  contacts: Row[];
  contactPhones: Row[];
  instances: Row[];
  messages: Row[];
  consents: Row[];
  suppressions: Row[];
  events: Row[];
  /** Integração Margens: vínculos do contato e a fila de retorno (integration_feedback_events). */
  vinculos: Row[];
  feedbackEvents: Row[];
  /** Usuários (nome de quem ligou/desligou uma configuração). */
  users: Row[];
};

export const createFakeDb = (): FakeDb => ({
  tenants: [],
  contacts: [],
  contactPhones: [],
  instances: [],
  messages: [],
  consents: [],
  suppressions: [],
  events: [],
  vinculos: [],
  feedbackEvents: [],
  users: [],
});

/** `uniqueKey`: colunas do índice único usado por `createMany({ skipDuplicates })` (valor nulo não colide). */
const table = (rows: () => Row[], prefix: string, uniqueKey: readonly string[] = ['tenantId', 'phoneHash', 'reason']) => ({
  findFirst: async (args: { where?: Row; orderBy?: unknown } = {}) =>
    sortRows(rows().filter((row) => matchesWhere(row, args.where)), args.orderBy)[0] ?? null,
  findUnique: async (args: { where: Row }) => {
    const where = { ...args.where };
    const compound = Object.entries(where).find(([, value]) => value && typeof value === 'object' && !(value instanceof Date));
    const flat = compound ? (compound[1] as Row) : where;
    return rows().find((row) => matchesWhere(row, flat)) ?? null;
  },
  findMany: async (args: { where?: Row; orderBy?: unknown; take?: number; skip?: number } = {}) => {
    const filtered = sortRows(rows().filter((row) => matchesWhere(row, args.where)), args.orderBy);
    return filtered.slice(args.skip ?? 0, args.take !== undefined ? (args.skip ?? 0) + args.take : undefined);
  },
  count: async (args: { where?: Row } = {}) => rows().filter((row) => matchesWhere(row, args.where)).length,
  create: async (args: { data: Row }) => {
    const row = { id: nextId(prefix), createdAt: new Date(), ...args.data };
    rows().push(row);
    return row;
  },
  createMany: async (args: { data: Row[]; skipDuplicates?: boolean }) => {
    let count = 0;
    for (const data of args.data) {
      const duplicate =
        uniqueKey.every((column) => data[column] !== null && data[column] !== undefined) &&
        rows().some((row) => uniqueKey.every((column) => row[column] === data[column]));
      if (duplicate && args.skipDuplicates) continue;
      rows().push({ id: nextId(prefix), createdAt: new Date(), ...data });
      count += 1;
    }
    return { count };
  },
  updateMany: async (args: { where?: Row; data: Row }) => {
    const matched = rows().filter((row) => matchesWhere(row, args.where));
    matched.forEach((row) => Object.assign(row, args.data));
    return { count: matched.length };
  },
  deleteMany: async (args: { where?: Row }) => {
    const all = rows();
    const keep = all.filter((row) => !matchesWhere(row, args.where));
    const count = all.length - keep.length;
    all.splice(0, all.length, ...keep);
    return { count };
  },
  delete: async (args: { where: Row }) => {
    const all = rows();
    const index = all.findIndex((row) => matchesWhere(row, args.where));
    const [removed] = all.splice(index, 1);
    return removed;
  },
});

/** Cliente compatível com o subconjunto do Prisma usado; `$executeRaw` aplica os patches de metadata.outreach. */
export const createFakePrisma = (db: FakeDb) => {
  const client: Record<string, unknown> = {
    tenant: table(() => db.tenants, 'tenant'),
    user: table(() => db.users, 'user'),
    contact: table(() => db.contacts, 'contact'),
    contactPhone: table(() => db.contactPhones, 'contact-phone'),
    whatsAppInstance: table(() => db.instances, 'instance'),
    message: table(() => db.messages, 'message'),
    contactConsent: table(() => db.consents, 'consent'),
    suppressionEntry: table(() => db.suppressions, 'suppression'),
    outreachEvent: table(() => db.events, 'event'),
    contactVinculo: table(() => db.vinculos, 'vinculo'),
    integrationFeedbackEvent: table(() => db.feedbackEvents, 'feedback', ['tenantId', 'provider', 'type', 'ref']),
    $queryRaw: async () => [{ ok: 1 }],
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('"whatsapp_instances"')) {
        const [patchJson, instanceId, tenantId] = values as [string, string, string];
        const instance = db.instances.find((row) => row.id === instanceId && row.tenantId === tenantId);
        if (instance) {
          const metadata = (instance.metadata && typeof instance.metadata === 'object' ? instance.metadata : {}) as Row;
          const outreach = (metadata.outreach && typeof metadata.outreach === 'object' ? metadata.outreach : {}) as Row;
          instance.metadata = { ...metadata, outreach: { ...outreach, ...JSON.parse(patchJson) } };
          return 1;
        }
        return 0;
      }
      if (sql.includes('"tenants"')) {
        const [outreachJson, tenantId] = values as [string, string];
        const tenant = db.tenants.find((row) => row.id === tenantId);
        if (tenant) {
          tenant.settings = { ...((tenant.settings as Row) ?? {}), outreach: JSON.parse(outreachJson) };
          return 1;
        }
      }
      return 0;
    },
  };
  client.$transaction = async (fn: (tx: unknown) => unknown) => fn(client);
  return client;
};

export const ENABLED_OUTREACH = {
  enabled: true,
  identity: { companyName: 'ACME Crédito', cnpj: '00.000.000/0001-00', partnerBank: 'Banco X' },
};

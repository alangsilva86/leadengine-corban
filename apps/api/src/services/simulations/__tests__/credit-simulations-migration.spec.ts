import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CREDIT_SIMULATION_LIMITS } from '@ticketz/contracts';

import type { MarginProduct } from '../../integrations/margens/contract';

/** A migração credit_simulations (SQL escrito à mão) precisa bater com o schema Prisma, com os limites e com o código. */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');
const prismaDir = path.join(repoRoot, 'packages/storage/prisma');
const MIGRATION = '20270307000100_credit_simulations';
const rawSql = readFileSync(path.join(prismaDir, `migrations/${MIGRATION}/migration.sql`), 'utf8');
const sql = rawSql
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('--'))
  .join('\n');
const rollback = rawSql
  .split('\n')
  .filter((line) => line.startsWith('-- '))
  .map((line) => line.slice(3))
  .join('\n');
const FATORCARD_MIGRATION = '20270311000100_fatorcard_benefit_simulations';
const fatorcardSql = readFileSync(path.join(prismaDir, `migrations/${FATORCARD_MIGRATION}/migration.sql`), 'utf8');
const schema = readFileSync(path.join(prismaDir, 'schema.prisma'), 'utf8');

const tableSql = (table: string): string => {
  const start = sql.indexOf(`CREATE TABLE "${table}" (`);
  return start < 0 ? '' : sql.slice(start, sql.indexOf('\n);', start));
};

const sqlColumns = (table: string): Map<string, string> =>
  new Map(
    tableSql(table)
      .split('\n')
      .map((line) => line.trim().match(/^"(\w+)" (.+?),?$/))
      .filter((match): match is RegExpMatchArray => match !== null)
      .map((match) => [match[1]!, match[2]!])
  );

const modelBody = (model: string): string => schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';

const prismaFields = (model: string): Map<string, { type: string; optional: boolean }> => {
  const scalars = new Set(['String', 'Int', 'DateTime', 'Json', 'Boolean']);
  return new Map(
    modelBody(model)
      .split('\n')
      .map((line) => line.trim().match(/^(\w+)\s+(\w+)(\?)?(\s|$)/))
      .filter((match): match is RegExpMatchArray => match !== null && scalars.has(match[2]!))
      .map((match) => [match[1]!, { type: match[2]!, optional: match[3] === '?' }])
  );
};

const MODELS = { credit_rate_tables: 'CreditRateTable', credit_simulations: 'CreditSimulation' } as const;

const MARGIN_PRODUCTS = {
  PAYROLL_LOAN: true,
  CREDIT_CARD: true,
  BENEFIT_PURCHASE: true,
  BENEFIT_WITHDRAWAL: true,
  BENEFIT: true,
  EVENTUAL: true,
} satisfies Record<MarginProduct, true>;

describe(`migração ${MIGRATION}`, () => {
  it('ordena depois das migrações do Margens e roda numa transação', () => {
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders.indexOf(MIGRATION)).toBeGreaterThan(folders.indexOf('20270306000200_outreach_events_tenant_type_index'));
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
    expect(sql).not.toMatch(/CONCURRENTLY/);
  });

  it('a sequência de migrações tem as colunas do model Prisma, com a mesma obrigatoriedade e os mesmos tipos', () => {
    for (const [table, model] of Object.entries(MODELS)) {
      expect(schema).toContain(`@@map("${table}")`);
      const columns = sqlColumns(table);
      if (table === 'credit_simulations') {
        for (const [, name, definition] of fatorcardSql.matchAll(/ADD COLUMN "(\w+)" ([^,;\n]+)/g)) {
          columns.set(name!, definition!);
        }
        expect(fatorcardSql).toContain('ALTER COLUMN "totalInterestCents" DROP NOT NULL');
        columns.set('totalInterestCents', columns.get('totalInterestCents')!.replace(' NOT NULL', ''));
      }
      const fields = prismaFields(model);
      expect(fields.size).toBeGreaterThanOrEqual(12);
      expect([...columns.keys()].sort()).toEqual([...fields.keys()].sort());
      for (const [name, field] of fields) {
        const definition = columns.get(name)!;
        expect({ name, notNull: definition.includes('NOT NULL') }).toEqual({ name, notNull: !field.optional });
        if (field.type === 'Int') expect(definition).toMatch(/^INTEGER/);
        if (field.type === 'Boolean') expect(definition).toMatch(/^BOOLEAN/);
        if (field.type === 'String') expect(definition).toMatch(/^TEXT/);
        if (field.type === 'Json') expect(definition).toMatch(/^JSONB/);
        if (field.type === 'DateTime') expect(definition).toMatch(/^(TIMESTAMP\(3\)|TIMESTAMPTZ\(3\))/);
      }
    }
    expect(sqlColumns('credit_simulations').get('marginObservedAt')).toBe('TIMESTAMPTZ(3) NOT NULL');
    expect(modelBody('CreditSimulation')).toMatch(/marginObservedAt\s+DateTime\s+@db\.Timestamptz\(3\)/);
  });

  it('simulação guarda tenant, contato, vínculo, lead, autor, entradas, resultado, margem e leitura usadas, tabela e banco', () => {
    expect([...sqlColumns('credit_simulations').keys()]).toEqual([
      'id',
      'tenantId',
      'contactId',
      'vinculoId',
      'leadId',
      'product',
      'installmentCents',
      'termMonths',
      'monthlyRateBps',
      'releasedCents',
      'totalPaidCents',
      'totalInterestCents',
      'marginAvailableCents',
      'marginObservedAt',
      'marginStale',
      'rateTableId',
      'rateTableName',
      'bank',
      'createdById',
      'createdByName',
      'createdAt',
    ]);
    // Imutável: não existe coluna (nem campo no model) de atualização.
    expect([...sqlColumns('credit_simulations').keys()].filter((name) => /updated/i.test(name))).toEqual([]);
    expect(modelBody('CreditSimulation')).not.toMatch(/@updatedAt/);
  });

  it('dinheiro em centavos INTEGER e taxa em pontos-base INTEGER (nunca float)', () => {
    const simulations = sqlColumns('credit_simulations');
    for (const column of ['installmentCents', 'releasedCents', 'totalPaidCents', 'totalInterestCents', 'marginAvailableCents', 'monthlyRateBps', 'termMonths']) {
      expect(simulations.get(column)).toBe('INTEGER NOT NULL');
    }
    const tables = sqlColumns('credit_rate_tables');
    for (const column of ['monthlyRateBps', 'minTermMonths', 'maxTermMonths']) {
      expect(tables.get(column)).toBe('INTEGER NOT NULL');
    }
    expect(sql).not.toMatch(/DOUBLE PRECISION|\bREAL\b|\bFLOAT|NUMERIC|DECIMAL|BIGINT/i);
    expect(`${modelBody('CreditSimulation')}${modelBody('CreditRateTable')}`).not.toMatch(/\bFloat\b|\bDecimal\b|\bBigInt\b/);
  });

  it('os CHECKs repetem no banco os limites do cálculo e a regra da margem', () => {
    const { minInstallmentCents, maxInstallmentCents, minTermMonths, maxTermMonths, minMonthlyRateBps, maxMonthlyRateBps } = CREDIT_SIMULATION_LIMITS;
    const simulations = tableSql('credit_simulations');
    expect(simulations).toContain(`CHECK ("installmentCents" BETWEEN ${minInstallmentCents} AND ${maxInstallmentCents})`);
    expect(simulations).toContain(`CHECK ("termMonths" BETWEEN ${minTermMonths} AND ${maxTermMonths})`);
    expect(simulations).toContain(`CHECK ("monthlyRateBps" BETWEEN ${minMonthlyRateBps} AND ${maxMonthlyRateBps})`);
    // A parcela nunca passa da margem livre usada — bloqueio também no banco.
    expect(simulations).toContain('CHECK ("marginAvailableCents" >= 1 AND "installmentCents" <= "marginAvailableCents")');
    expect(simulations).toContain('CHECK ("totalPaidCents" = "installmentCents" * "termMonths")');
    expect(simulations).toContain('CHECK ("releasedCents" BETWEEN 0 AND "totalPaidCents")');
    expect(simulations).toContain('CHECK ("totalInterestCents" = "totalPaidCents" - "releasedCents")');
    // parcela × prazo no pior caso cabe em INTEGER (o CHECK de total não estoura).
    expect(maxInstallmentCents * maxTermMonths).toBeLessThanOrEqual(2_147_483_647);
    const products = [...(simulations.match(/"product" IN \(([^)]*)\)/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(([, product]) => product);
    expect(products.sort()).toEqual(Object.keys(MARGIN_PRODUCTS).sort());

    const tables = tableSql('credit_rate_tables');
    expect(tables).toContain(`CHECK ("monthlyRateBps" BETWEEN ${minMonthlyRateBps} AND ${maxMonthlyRateBps})`);
    expect(tables).toContain(`CHECK ("minTermMonths" >= ${minTermMonths} AND "maxTermMonths" <= ${maxTermMonths} AND "minTermMonths" <= "maxTermMonths")`);
    expect(tables).toContain('CHECK (char_length(btrim("name")) BETWEEN 1 AND 120)');
  });

  it('índices e unicidade iguais aos do schema', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX "credit_rate_tables_tenantId_name_key" ON "credit_rate_tables"("tenantId", "name");');
    expect(modelBody('CreditRateTable')).toMatch(/@@unique\(\[tenantId, name\]\)/);
    for (const [index, columns, pattern] of [
      ['credit_simulations_tenantId_contactId_createdAt_idx', '"tenantId", "contactId", "createdAt"', /@@index\(\[tenantId, contactId, createdAt\]\)/],
      ['credit_simulations_tenantId_vinculoId_createdAt_idx', '"tenantId", "vinculoId", "createdAt"', /@@index\(\[tenantId, vinculoId, createdAt\]\)/],
      ['credit_simulations_leadId_idx', '"leadId"', /@@index\(\[leadId\]\)/],
      ['credit_simulations_rateTableId_idx', '"rateTableId"', /@@index\(\[rateTableId\]\)/],
    ] as const) {
      expect(sql).toContain(`CREATE INDEX "${index}" ON "credit_simulations"(${columns});`);
      expect(modelBody('CreditSimulation')).toMatch(pattern);
    }
    // Só as tabelas novas ganham índice.
    const indexed = [...new Set([...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"/g)].map(([, table]) => table))].sort();
    expect(indexed).toEqual(['credit_rate_tables', 'credit_simulations']);
  });

  it('FKs: CASCADE para tenant, contato e vínculo; SET NULL para lead e tabela de taxa (iguais às relações do Prisma)', () => {
    const simulations = tableSql('credit_simulations');
    expect(simulations).toContain('FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE');
    expect(simulations).toContain('FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE');
    expect(simulations).toContain('FOREIGN KEY ("vinculoId") REFERENCES "contact_vinculos"("id") ON DELETE CASCADE');
    expect(simulations).toContain('FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE SET NULL');
    expect(simulations).toContain('FOREIGN KEY ("rateTableId") REFERENCES "credit_rate_tables"("id") ON DELETE SET NULL');
    expect(tableSql('credit_rate_tables')).toContain('FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE');
    const model = modelBody('CreditSimulation');
    expect(model).toMatch(/tenant\s+Tenant\s+@relation\(fields: \[tenantId\], references: \[id\], onDelete: Cascade\)/);
    expect(model).toMatch(/contact\s+Contact\s+@relation\(fields: \[contactId\], references: \[id\], onDelete: Cascade\)/);
    expect(model).toMatch(/vinculo\s+ContactVinculo\s+@relation\(fields: \[vinculoId\], references: \[id\], onDelete: Cascade\)/);
    expect(model).toMatch(/lead\s+Lead\?\s+@relation\(fields: \[leadId\], references: \[id\], onDelete: SetNull\)/);
    expect(model).toMatch(/rateTable\s+CreditRateTable\?\s+@relation\(fields: \[rateTableId\], references: \[id\], onDelete: SetNull\)/);
    // A tabela de taxa é criada antes de ser referenciada.
    expect(sql.indexOf('CREATE TABLE "credit_rate_tables"')).toBeLessThan(sql.indexOf('CREATE TABLE "credit_simulations"'));
  });

  it('imutável no banco: gatilho BEFORE UPDATE que só deixa as FKs opcionais virarem NULL', () => {
    expect(sql).toMatch(/CREATE FUNCTION "credit_simulations_block_update"\(\) RETURNS TRIGGER AS \$\$[\s\S]*?\$\$ LANGUAGE plpgsql;/);
    expect(sql).toMatch(/CREATE TRIGGER "credit_simulations_immutable"\s+BEFORE UPDATE ON "credit_simulations"\s+FOR EACH ROW EXECUTE FUNCTION "credit_simulations_block_update"\(\);/);
    const body = sql.match(/RETURNS TRIGGER AS \$\$([\s\S]*?)\$\$ LANGUAGE plpgsql;/)?.[1] ?? '';
    // Compara a linha inteira menos as duas FKs opcionais: coluna nova fica protegida sem mexer no gatilho.
    expect(body).toContain(`((to_jsonb(NEW) - 'leadId'::text) - 'rateTableId'::text) IS DISTINCT FROM ((to_jsonb(OLD) - 'leadId'::text) - 'rateTableId'::text)`);
    expect(body).toContain('NEW."leadId" IS NOT NULL AND NEW."leadId" IS DISTINCT FROM OLD."leadId"');
    expect(body).toContain('NEW."rateTableId" IS NOT NULL AND NEW."rateTableId" IS DISTINCT FROM OLD."rateTableId"');
    expect(body).toMatch(/RAISE EXCEPTION/);
    expect(body).toMatch(/RETURN NEW;/);
    // As únicas colunas liberadas são exatamente as que têm FK ON DELETE SET NULL.
    const setNull = [...tableSql('credit_simulations').matchAll(/FOREIGN KEY \("(\w+)"\) REFERENCES "\w+"\("id"\) ON DELETE SET NULL/g)].map(([, column]) => column);
    expect(setNull.sort()).toEqual(['leadId', 'rateTableId']);
    // DELETE continua permitido (exclusão em cascata do contato/tenant).
    expect(sql).not.toMatch(/BEFORE (INSERT OR )?(UPDATE OR )?DELETE/);
  });

  it('não altera tabelas, dados nem enums existentes, e o rollback desfaz tudo o que foi criado', () => {
    expect(sql).not.toMatch(/ALTER TABLE|ALTER TYPE|CREATE TYPE|\bUPDATE "|DELETE FROM|INSERT INTO|DROP /);
    for (const statement of [
      'DROP TRIGGER "credit_simulations_immutable" ON "credit_simulations";',
      'DROP FUNCTION "credit_simulations_block_update"();',
      'DROP TABLE "credit_simulations";',
      'DROP TABLE "credit_rate_tables";',
    ]) {
      expect(rollback).toContain(statement);
    }
    expect(rollback.indexOf('DROP TABLE "credit_simulations";')).toBeLessThan(rollback.indexOf('DROP TABLE "credit_rate_tables";'));
  });
});


describe(`migração ${FATORCARD_MIGRATION}`, () => {
  it('adiciona o catálogo e o estado da margem mantendo os registros Price', () => {
    expect(FATORCARD_MIGRATION > MIGRATION).toBe(true);
    expect(fatorcardSql.trim()).toMatch(/^BEGIN;[\s\S]*COMMIT;$/);
    expect(fatorcardSql).toContain("ADD COLUMN \"marginAvailability\" TEXT NOT NULL DEFAULT 'AVAILABLE'");
    expect(fatorcardSql).toContain('"totalInterestCents" = "totalPaidCents" - "releasedCents"');
    expect(fatorcardSql).toContain('"totalInterestCents" IS NULL');
    expect(fatorcardSql).toContain("\"marginAvailability\" IN ('AVAILABLE', 'BLOCKED')");
    expect(fatorcardSql).not.toMatch(/DROP TRIGGER|DROP TABLE|UPDATE "credit_simulations"/);
  });
});

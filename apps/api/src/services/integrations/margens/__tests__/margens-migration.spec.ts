import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { REMOVABLE_SUPPRESSION_REASONS, SUPPRESSION_REASONS } from '../../../outreach/suppression';

/** A migração margens_integration (SQL escrito à mão) precisa bater com o schema Prisma e com o código. */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../../');
const prismaDir = path.join(repoRoot, 'packages/storage/prisma');
const MIGRATION = '20270305000100_margens_integration';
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
const schema = readFileSync(path.join(prismaDir, 'schema.prisma'), 'utf8');

const prismaEnum = (name: string): string[] =>
  (schema.match(new RegExp(`enum ${name} \\{([^}]*)\\}`))?.[1] ?? '').split('\n').map((line) => line.trim()).filter(Boolean);

/** Corpo do CREATE TABLE. */
const tableSql = (table: string): string => {
  const start = sql.indexOf(`CREATE TABLE "${table}" (`);
  return start < 0 ? '' : sql.slice(start, sql.indexOf('\n);', start));
};

/** Colunas do CREATE TABLE: nome → definição (tipo + restrições). */
const sqlColumns = (table: string): Map<string, string> =>
  new Map(
    tableSql(table)
      .split('\n')
      .map((line) => line.trim().match(/^"(\w+)" (.+?),?$/))
      .filter((match): match is RegExpMatchArray => match !== null)
      .map((match) => [match[1]!, match[2]!])
  );

/** Campos escalares do model Prisma: nome → { tipo, opcional }. */
const prismaFields = (model: string): Map<string, { type: string; optional: boolean }> => {
  const body = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
  const scalars = new Set(['String', 'Int', 'DateTime', 'Json', 'Boolean']);
  return new Map(
    body
      .split('\n')
      .map((line) => line.trim().match(/^(\w+)\s+(\w+)(\?)?(\s|$)/))
      .filter((match): match is RegExpMatchArray => match !== null && scalars.has(match[2]!))
      .map((match) => [match[1]!, { type: match[2]!, optional: match[3] === '?' }])
  );
};

const MODELS = {
  integration_credentials: 'IntegrationCredential',
  contact_vinculos: 'ContactVinculo',
  contact_vinculo_margins: 'ContactVinculoMargin',
} as const;

/** Colunas que o model ganhou em migrações posteriores (conferidas no teste da migração que as cria). */
const ADDED_LATER: Partial<Record<keyof typeof MODELS, string[]>> = {
  contact_vinculos: ['refreshRequestedAt'], // 20270306000100_margens_feedback
};

describe(`migração ${MIGRATION}`, () => {
  it('ordena depois da migração de outreach e roda numa transação', () => {
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders.indexOf(MIGRATION)).toBeGreaterThan(folders.indexOf('20270301000100_outreach_guardrails'));
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
  });

  it('cada tabela tem exatamente as colunas do model Prisma, com a mesma obrigatoriedade', () => {
    for (const [table, model] of Object.entries(MODELS)) {
      expect(schema).toContain(`@@map("${table}")`);
      const columns = sqlColumns(table);
      const fields = prismaFields(model);
      for (const later of ADDED_LATER[table as keyof typeof MODELS] ?? []) {
        expect(fields.delete(later)).toBe(true);
      }
      expect(fields.size).toBeGreaterThanOrEqual(11);
      expect([...columns.keys()].sort()).toEqual([...fields.keys()].sort());
      for (const [name, field] of fields) {
        const definition = columns.get(name)!;
        expect({ name, notNull: definition.includes('NOT NULL') }).toEqual({ name, notNull: !field.optional });
        if (field.type === 'Int') expect(definition).toMatch(/^INTEGER/);
        if (field.type === 'Json') expect(definition).toMatch(/^JSONB/);
        if (field.type === 'String') expect(definition).toMatch(/^TEXT/);
        if (field.type === 'DateTime') expect(definition).toMatch(/^(TIMESTAMP\(3\)|TIMESTAMPTZ\(3\)|DATE)/);
      }
    }
  });

  it('margens em centavos inteiros (nunca float) e única por vínculo + produto', () => {
    const margins = sqlColumns('contact_vinculo_margins');
    for (const column of ['totalCents', 'reservedCents', 'availableCents']) {
      expect(margins.get(column)).toBe('INTEGER');
    }
    expect(sql).not.toMatch(/DOUBLE PRECISION|\bREAL\b|\bFLOAT|NUMERIC|DECIMAL/i);
    expect(schema.match(/model ContactVinculoMargin \{[\s\S]*?\n\}/)![0]).not.toMatch(/\bFloat\b|\bDecimal\b/);
    expect(sql).toContain('CREATE UNIQUE INDEX "contact_vinculo_margins_vinculoId_product_key" ON "contact_vinculo_margins"("vinculoId", "product");');
    expect(schema).toMatch(/@@unique\(\[vinculoId, product\]\)/);
  });

  it('vínculo único por tenant + origem + id externo, com personKey indexada por tenant', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX "contact_vinculos_tenantId_source_externalId_key" ON "contact_vinculos"("tenantId", "source", "externalId");');
    expect(sql).toContain('CREATE INDEX "contact_vinculos_tenantId_personKey_idx" ON "contact_vinculos"("tenantId", "personKey");');
    expect(sql).toContain('CREATE INDEX "contact_vinculos_tenantId_contactId_idx" ON "contact_vinculos"("tenantId", "contactId");');
    expect(schema).toMatch(/@@unique\(\[tenantId, source, externalId\]\)/);
    expect(schema).toMatch(/@@index\(\[tenantId, personKey\]\)/);
    // O CPF completo não tem onde ser gravado: só a máscara, limitada pelo banco.
    expect([...sqlColumns('contact_vinculos').keys()].filter((name) => /cpf|document/i.test(name))).toEqual(['cpfMasked']);
    expect(sql).toMatch(/CONSTRAINT "contact_vinculos_cpfMasked_check" CHECK/);
  });

  it('credencial com keyId único e segredo só cifrado', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX "integration_credentials_keyId_key" ON "integration_credentials"("keyId");');
    expect(schema).toMatch(/keyId\s+String\s+@unique/);
    const columns = [...sqlColumns('integration_credentials').keys()];
    expect(columns).toEqual(expect.arrayContaining(['tenantId', 'keyId', 'secretCiphertext', 'label', 'createdById', 'revokedAt', 'lastUsedAt']));
    expect(columns.filter((name) => /secret/i.test(name))).toEqual(['secretCiphertext']);
    expect(sql).toMatch(/CHECK \("secretCiphertext" LIKE 'v1\.%'\)/);
  });

  it('acrescenta DECEASED ao enum e a data de óbito ao contato sem reescrever nem indexar tabela existente', () => {
    expect(sql).toContain(`ALTER TYPE "SuppressionReason" ADD VALUE IF NOT EXISTS 'DECEASED';`);
    expect(prismaEnum('SuppressionReason')).toEqual([...SUPPRESSION_REASONS]);
    expect(prismaEnum('SuppressionReason')).toContain('DECEASED');
    expect(REMOVABLE_SUPPRESSION_REASONS.has('DECEASED')).toBe(false);
    expect(sql).toMatch(/ALTER TABLE "contacts"\s+ADD COLUMN "deceasedAt" TIMESTAMPTZ\(3\);/);
    expect(schema).toMatch(/deceasedAt\s+DateTime\?\s+@db\.Timestamptz\(3\)/);
    // Só tabelas novas ganham índice; nada de UPDATE/backfill nem de mexer em messages/tickets.
    const indexedTables = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"/g)].map(([, table]) => table);
    expect([...new Set(indexedTables)].sort()).toEqual(Object.keys(MODELS).sort());
    expect(sql).not.toMatch(/\bUPDATE "|\bDELETE FROM|ON "messages"|ON "tickets"|ALTER TABLE "(?!contacts")/);
    // O valor novo do enum não é usado na mesma transação em que é criado (nenhuma linha é gravada com ele).
    expect(sql).not.toMatch(/INSERT INTO|::"SuppressionReason"|"suppression_entries"/);
  });

  it('FKs com CASCADE para tenant, contato e vínculo; o rollback desfaz as tabelas e a coluna', () => {
    expect(tableSql('integration_credentials')).toContain('REFERENCES "tenants"("id") ON DELETE CASCADE');
    expect(tableSql('contact_vinculos')).toContain('REFERENCES "tenants"("id") ON DELETE CASCADE');
    expect(tableSql('contact_vinculos')).toContain('REFERENCES "contacts"("id") ON DELETE CASCADE');
    expect(tableSql('contact_vinculo_margins')).toContain('REFERENCES "contact_vinculos"("id") ON DELETE CASCADE');
    for (const statement of [
      'DROP TABLE "contact_vinculo_margins";',
      'DROP TABLE "contact_vinculos";',
      'DROP TABLE "integration_credentials";',
      'ALTER TABLE "contacts" DROP COLUMN "deceasedAt";',
    ]) {
      expect(rollback).toContain(statement);
    }
  });
});

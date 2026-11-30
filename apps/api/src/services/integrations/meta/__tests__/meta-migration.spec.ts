import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * As migrações da Meta foram escritas à mão a partir do diff do Prisma. Os testes da integração usam Prisma falso, então
 * só este arquivo confere o SQL: todo tipo usado numa coluna precisa existir antes (o deploy de 30/11/2026 falhou
 * porque os CREATE TYPE dos enums novos tinham ficado de fora).
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../../');
const prismaDir = path.join(repoRoot, 'packages/storage/prisma');
const migrationsDir = path.join(prismaDir, 'migrations');
const ENUM_MIGRATION = '20270310000100_meta_channel_types';
const TABLES_MIGRATION = '20270310000200_meta_channels';

const stripComments = (sql: string) =>
  sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');

const folders = readdirSync(migrationsDir).filter((name) => /^\d{14}_/.test(name)).sort();
const readMigration = (name: string) => stripComments(readFileSync(path.join(migrationsDir, name, 'migration.sql'), 'utf8'));
const schema = readFileSync(path.join(prismaDir, 'schema.prisma'), 'utf8');

const prismaEnum = (name: string): string[] =>
  (schema.match(new RegExp(`enum ${name} \\{([\\s\\S]*?)\\}`))?.[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[A-Z_]+$/.test(line));

/** Tipos (enums) criados por todas as migrações até `upTo`, inclusive. */
const typesCreatedUpTo = (upTo: string): Set<string> => {
  const created = new Set<string>();
  for (const folder of folders.slice(0, folders.indexOf(upTo) + 1)) {
    for (const match of readMigration(folder).matchAll(/CREATE TYPE "([A-Za-z]+)" AS ENUM/g)) created.add(match[1]!);
  }
  return created;
};

describe('migrações da Meta', () => {
  it('rodam nesta ordem: enum de canal sem transação, depois as tabelas numa transação', () => {
    expect(folders.indexOf(ENUM_MIGRATION)).toBeGreaterThan(-1);
    expect(folders.indexOf(TABLES_MIGRATION)).toBe(folders.indexOf(ENUM_MIGRATION) + 1);
    const enumSql = readMigration(ENUM_MIGRATION).trim();
    expect(enumSql).not.toMatch(/BEGIN|COMMIT/);
    expect(enumSql).toContain(`ALTER TYPE "ChannelType" ADD VALUE IF NOT EXISTS 'MESSENGER';`);
    expect(enumSql).toContain(`ALTER TYPE "ChannelType" ADD VALUE IF NOT EXISTS 'INSTAGRAM';`);
    const tablesSql = readMigration(TABLES_MIGRATION).trim();
    expect(tablesSql.startsWith('BEGIN;')).toBe(true);
    expect(tablesSql.endsWith('COMMIT;')).toBe(true);
  });

  it('todo tipo usado em coluna já existe quando a tabela é criada', () => {
    const sql = readMigration(TABLES_MIGRATION);
    const available = typesCreatedUpTo(TABLES_MIGRATION);
    const used = new Set([...sql.matchAll(/^\s+"[A-Za-z]+" "([A-Za-z]+)"/gm)].map((match) => match[1]!));
    expect(used.size).toBeGreaterThan(0);
    for (const type of used) expect(available, `tipo ${type} sem CREATE TYPE`).toContain(type);
  });

  it('os valores dos enums novos batem com o schema Prisma', () => {
    const sql = readMigration(TABLES_MIGRATION);
    for (const name of ['MetaAssetKind', 'MetaConnectionStatus', 'MetaLeadIntakeStatus']) {
      const values = sql.match(new RegExp(`CREATE TYPE "${name}" AS ENUM \\(([^)]*)\\)`))?.[1] ?? '';
      expect(values.split(',').map((value) => value.trim().replace(/'/g, ''))).toEqual(prismaEnum(name));
    }
    expect(prismaEnum('ChannelType')).toEqual(expect.arrayContaining(['MESSENGER', 'INSTAGRAM']));
  });

  it('cria todas as tabelas dos modelos da Meta', () => {
    const sql = readMigration(TABLES_MIGRATION);
    for (const table of [
      'meta_assets',
      'meta_authorizations',
      'meta_webhook_events',
      'contact_social_identities',
      'meta_lead_forms',
      'meta_lead_intakes',
    ]) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
      expect(schema).toContain(`@@map("${table}")`);
    }
  });
});

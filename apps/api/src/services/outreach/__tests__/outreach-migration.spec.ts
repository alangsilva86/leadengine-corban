import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { SUPPRESSION_REASONS } from '../suppression';
import { CONSENT_LEGAL_BASES, CONSENT_SOURCE_TYPES } from '../consent';

/** A migração outreach_guardrails (SQL escrito à mão) precisa bater com o schema Prisma e com o código. */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');
const prismaDir = path.join(repoRoot, 'packages/storage/prisma');
const MIGRATION = '20270301000100_outreach_guardrails';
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

const sqlEnum = (name: string): string[] =>
  [...(sql.match(new RegExp(`CREATE TYPE "${name}" AS ENUM \\(([^)]*)\\)`))?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map(([, value]) => value!);
const prismaEnum = (name: string): string[] =>
  (schema.match(new RegExp(`enum ${name} \\{([^}]*)\\}`))?.[1] ?? '').split('\n').map((line) => line.trim()).filter(Boolean);

/**
 * Valores acrescentados aos enums por migrações posteriores (20270305000100_margens_integration: DECEASED;
 * 20270309000100_outreach_settings_changed_event: SETTINGS_CHANGED).
 */
const ADDED_LATER: Record<string, string[]> = { SuppressionReason: ['DECEASED'], OutreachEventType: ['SETTINGS_CHANGED'] };

describe(`migração ${MIGRATION}`, () => {
  it('ordena depois da migração anterior', () => {
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders).toContain(MIGRATION);
    expect(folders.indexOf(MIGRATION)).toBeGreaterThan(folders.indexOf('20270223000100_unified_lead_stage'));
  });

  it('roda numa transação e cria os enums iguais ao schema Prisma e ao código', () => {
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
    for (const name of ['ConsentLegalBasis', 'ConsentSourceType', 'SuppressionReason', 'OutreachEventType']) {
      expect([...sqlEnum(name), ...(ADDED_LATER[name] ?? [])]).toEqual(prismaEnum(name));
      expect(sqlEnum(name).length).toBeGreaterThan(0);
    }
    expect([...sqlEnum('SuppressionReason'), ...ADDED_LATER.SuppressionReason!]).toEqual([...SUPPRESSION_REASONS]);
    expect(sqlEnum('ConsentLegalBasis')).toEqual([...CONSENT_LEGAL_BASES]);
    expect(sqlEnum('ConsentSourceType')).toEqual([...CONSENT_SOURCE_TYPES]);
    expect(sqlEnum('OutreachEventType')).toEqual(
      expect.arrayContaining(['FIRST_CONTACT_SENT', 'REENGAGEMENT_SENT', 'BLOCKED', 'OPT_OUT_RECEIVED', 'SUPPRESSION_ADDED', 'RESTRICTION_DETECTED', 'RESTRICTION_CLEARED', 'CAP_WARNING'])
    );
  });

  it('cria as tabelas, índices e unicidade da especificação', () => {
    for (const table of ['contact_consents', 'suppression_entries', 'outreach_events']) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
      expect(schema).toContain(`@@map("${table}")`);
    }
    expect(sql).toContain('CREATE INDEX "contact_consents_tenantId_contactId_createdAt_idx" ON "contact_consents"("tenantId", "contactId", "createdAt");');
    expect(sql).toContain('CREATE UNIQUE INDEX "suppression_entries_tenantId_phoneHash_reason_key" ON "suppression_entries"("tenantId", "phoneHash", "reason");');
    expect(sql).toContain('CREATE INDEX "outreach_events_tenantId_instanceId_type_createdAt_idx" ON "outreach_events"("tenantId", "instanceId", "type", "createdAt");');
    expect(sql).toContain('CREATE INDEX "outreach_events_tenantId_contactId_createdAt_idx" ON "outreach_events"("tenantId", "contactId", "createdAt");');
    expect(sql).toMatch(/"phoneHash" ~ '\^\[0-9a-f\]\{64\}\$'/);
    expect(sql).toMatch(/"details" JSONB NOT NULL DEFAULT '\{\}'/);
  });

  it('adiciona as colunas do INSS sem reescrever contacts e não indexa messages', () => {
    expect(sql).toMatch(/ALTER TABLE "contacts"\s+ADD COLUMN "isInssBeneficiary" BOOLEAN NOT NULL DEFAULT false,\s+ADD COLUMN "inssBenefitGrantedAt" TIMESTAMPTZ\(3\);/);
    expect(schema).toMatch(/isInssBeneficiary\s+Boolean\s+@default\(false\)/);
    expect(schema).toMatch(/inssBenefitGrantedAt\s+DateTime\?\s+@db\.Timestamptz\(3\)/);
    expect(sql).not.toMatch(/ON "messages"/);
    expect(sql).not.toMatch(/UPDATE "/);
  });

  it('a supressão não tem FK para contacts (opt-out sobrevive à exclusão do contato); o rollback desfaz tudo', () => {
    const suppressionTable = sql.slice(sql.indexOf('CREATE TABLE "suppression_entries"'), sql.indexOf('CREATE UNIQUE INDEX "suppression_entries'));
    expect(suppressionTable).not.toContain('REFERENCES "contacts"');
    for (const statement of [
      'DROP TABLE "outreach_events";',
      'DROP TABLE "suppression_entries";',
      'DROP TABLE "contact_consents";',
      'DROP TYPE "OutreachEventType";',
      'DROP TYPE "SuppressionReason";',
      'DROP TYPE "ConsentSourceType";',
      'DROP TYPE "ConsentLegalBasis";',
    ]) {
      expect(rollback).toContain(statement);
    }
    expect(rollback).toMatch(/ALTER TABLE "contacts" DROP COLUMN "inssBenefitGrantedAt", DROP COLUMN "isInssBeneficiary";/);
  });
});

describe('migração 20270309000100_outreach_settings_changed_event', () => {
  const NAME = '20270309000100_outreach_settings_changed_event';
  const statements = readFileSync(path.join(prismaDir, `migrations/${NAME}/migration.sql`), 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();

  it('só acrescenta SETTINGS_CHANGED ao enum (um comando, idempotente) e ordena depois das anteriores', () => {
    expect(statements).toBe(`ALTER TYPE "OutreachEventType" ADD VALUE IF NOT EXISTS 'SETTINGS_CHANGED';`);
    expect(prismaEnum('OutreachEventType')).toContain('SETTINGS_CHANGED');
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders.indexOf(NAME)).toBeGreaterThan(folders.indexOf('20270308000100_consent_phone_and_contact_expiry'));
  });
});

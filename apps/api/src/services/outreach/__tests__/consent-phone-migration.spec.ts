import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { fingerprintPhone } from '../phone-hash';

/** A migração consent_phone_and_contact_expiry (SQL escrito à mão) precisa bater com o schema Prisma e com o código. */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');
const prismaDir = path.join(repoRoot, 'packages/storage/prisma');
const MIGRATION = '20270308000100_consent_phone_and_contact_expiry';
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
const modelBody = (model: string): string => schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';

describe(`migração ${MIGRATION}`, () => {
  it('vem depois da simulação de crédito (seguida só pelo novo tipo de evento de outreach) e roda numa transação', () => {
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders.slice(folders.indexOf(MIGRATION) + 1)).toEqual(['20270309000100_outreach_settings_changed_event']);
    expect(folders.indexOf(MIGRATION)).toBeGreaterThan(folders.indexOf('20270307000100_credit_simulations'));
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
  });

  it('consentimento ganha o telefone para o qual foi dado: colunas anuláveis, sem default, sem reescrever nem varrer a tabela', () => {
    expect(sql).toMatch(/ALTER TABLE "contact_consents"\s+ADD COLUMN "phoneHash" TEXT,\s+ADD COLUMN "phoneLast4" TEXT;/);
    expect(modelBody('ContactConsent')).toMatch(/phoneHash\s+String\?/);
    expect(modelBody('ContactConsent')).toMatch(/phoneLast4\s+String\?/);
    expect(sql).not.toMatch(/ADD COLUMN "[^"]+" \w+(\(\d+\))? (NOT NULL|DEFAULT)/);
    // CHECK entra NOT VALID (vale para escrita nova, não varre as linhas existentes).
    const check = sql.match(/ADD CONSTRAINT "contact_consents_phoneHash_check" CHECK \(([\s\S]*?)\) NOT VALID;/)?.[1] ?? '';
    expect(check).toContain(`"phoneHash" IS NULL AND "phoneLast4" IS NULL`);
    expect(check).toContain(`"phoneHash" ~ '^[0-9a-f]{64}$' AND "phoneLast4" ~ '^[0-9]{4}$'`);
    // O que o código grava cabe no CHECK: o mesmo hash (sha256 hex) e final da lista de supressão.
    const fingerprint = fingerprintPhone('+5562991110001')!;
    expect(fingerprint.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint.last4).toMatch(/^[0-9]{4}$/);
    // Não guarda o telefone em si.
    expect(sql).not.toMatch(/"phone"|"phoneNumber"|"phoneE164"/);
  });

  it('consentimentos antigos ficam como estão: nenhum backfill, nenhuma mudança de dado ou enum', () => {
    expect(sql).not.toMatch(/\bUPDATE "|DELETE FROM|INSERT INTO|ALTER TYPE|DROP |CONCURRENTLY/);
    const altered = [...new Set([...sql.matchAll(/ALTER TABLE "(\w+)"/g)].map(([, table]) => table))];
    expect(altered).toEqual(['contact_consents']);
  });

  it('índice para a rotina do vencimento do contato, igual ao do schema', () => {
    expect(sql).toContain('CREATE INDEX "contact_vinculos_contactsExpiresAt_idx" ON "contact_vinculos"("contactsExpiresAt");');
    expect(modelBody('ContactVinculo')).toMatch(/@@index\(\[contactsExpiresAt\]\)/);
    const indexed = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"/g)].map(([, table]) => table);
    expect(indexed).toEqual(['contact_vinculos']);
  });

  it('o rollback desfaz tudo o que foi criado', () => {
    for (const statement of [
      'DROP INDEX "contact_vinculos_contactsExpiresAt_idx";',
      'ALTER TABLE "contact_consents" DROP CONSTRAINT "contact_consents_phoneHash_check";',
      'ALTER TABLE "contact_consents" DROP COLUMN "phoneHash";',
      'ALTER TABLE "contact_consents" DROP COLUMN "phoneLast4";',
    ]) {
      expect(rollback).toContain(statement);
    }
  });
});

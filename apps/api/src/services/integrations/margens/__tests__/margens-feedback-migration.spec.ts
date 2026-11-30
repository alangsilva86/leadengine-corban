import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { LOSS_REASON_CODES } from '../../../../lib/lead-stages';
import { DEFAULT_OUTREACH_LIMITS } from '../../../outreach/settings';
import type { LeadEngineFeedbackType, LossReasonCode } from '../contract';

/** A migração margens_feedback (SQL escrito à mão) precisa bater com o schema Prisma, com o contrato e com o código. */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../../');
const prismaDir = path.join(repoRoot, 'packages/storage/prisma');
const MIGRATION = '20270306000100_margens_feedback';
const INDEX_MIGRATION = '20270306000200_outreach_events_tenant_type_index';
const rawSql = readFileSync(path.join(prismaDir, `migrations/${MIGRATION}/migration.sql`), 'utf8');
const rawIndexSql = readFileSync(path.join(prismaDir, `migrations/${INDEX_MIGRATION}/migration.sql`), 'utf8');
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
  const scalars = new Set(['String', 'Int', 'BigInt', 'DateTime', 'Json', 'Boolean']);
  return new Map(
    modelBody(model)
      .split('\n')
      .map((line) => line.trim().match(/^(\w+)\s+(\w+)(\?)?(\s|$)/))
      .filter((match): match is RegExpMatchArray => match !== null && scalars.has(match[2]!))
      .map((match) => [match[1]!, { type: match[2]!, optional: match[3] === '?' }])
  );
};

/** Tipos do contrato: se o contrato ganhar um tipo de retorno, o CHECK da tabela precisa de nova migração. */
const FEEDBACK_TYPES = {
  'outreach.sent': true,
  'contact.replied': true,
  'lead.stage_changed': true,
  'contact.opted_out': true,
  'contact.invalid_number': true,
  'simulation.created': true,
  'deal.won': true,
  'margin.refresh_requested': true,
} satisfies Record<LeadEngineFeedbackType, true>;

describe(`migração ${MIGRATION}`, () => {
  it('ordena depois da ingestão do Margens e roda numa transação', () => {
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders.indexOf(MIGRATION)).toBeGreaterThan(folders.indexOf('20270305000100_margens_integration'));
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
  });

  it('fila de retorno: exatamente as colunas do model, com a mesma obrigatoriedade e os mesmos tipos', () => {
    expect(schema).toContain('@@map("integration_feedback_events")');
    const columns = sqlColumns('integration_feedback_events');
    const fields = prismaFields('IntegrationFeedbackEvent');
    expect([...columns.keys()].sort()).toEqual([...fields.keys()].sort());
    expect([...fields.keys()].sort()).toEqual(['contactId', 'createdAt', 'id', 'occurredAt', 'payload', 'provider', 'ref', 'seq', 'tenantId', 'type']);
    for (const [name, field] of fields) {
      const definition = columns.get(name)!;
      expect({ name, notNull: definition.includes('NOT NULL') }).toEqual({ name, notNull: !field.optional });
      if (field.type === 'BigInt') expect(definition).toMatch(/^BIGINT/);
      if (field.type === 'Json') expect(definition).toMatch(/^JSONB/);
      if (field.type === 'String') expect(definition).toMatch(/^TEXT/);
      if (field.type === 'DateTime') expect(definition).toMatch(/^(TIMESTAMP\(3\)|TIMESTAMPTZ\(3\))/);
    }
    expect(tableSql('integration_feedback_events')).toContain('REFERENCES "tenants"("id") ON DELETE CASCADE');
  });

  it('cursor por tenant: seq nasce nulo (quem numera é a leitura), é único por tenant e o id é estável', () => {
    const columns = sqlColumns('integration_feedback_events');
    // Sem sequência no INSERT: nada de SERIAL/IDENTITY/DEFAULT nextval — é isso que evita pular linha confirmada fora de ordem.
    expect(columns.get('seq')).toBe('BIGINT');
    expect(sql).not.toMatch(/SERIAL|IDENTITY|nextval|CREATE SEQUENCE/i);
    expect(modelBody('IntegrationFeedbackEvent')).toMatch(/seq\s+BigInt\?/);
    expect(modelBody('IntegrationFeedbackEvent')).not.toMatch(/autoincrement/);
    expect(sql).toContain('CONSTRAINT "integration_feedback_events_pkey" PRIMARY KEY ("id")');
    expect(sql).toContain('CREATE UNIQUE INDEX "integration_feedback_events_tenantId_provider_seq_key" ON "integration_feedback_events"("tenantId", "provider", "seq");');
    expect(sql).toContain('CREATE UNIQUE INDEX "integration_feedback_events_tenantId_provider_type_ref_key" ON "integration_feedback_events"("tenantId", "provider", "type", "ref");');
    expect(sql).toContain('CREATE INDEX "integration_feedback_events_tenantId_contactId_type_occurredAt_idx" ON "integration_feedback_events"("tenantId", "contactId", "type", "occurredAt");');
    expect(schema).toMatch(/@@unique\(\[tenantId, provider, seq\]\)/);
    expect(schema).toMatch(/@@unique\(\[tenantId, provider, type, ref\]\)/);
    expect(schema).toMatch(/@@index\(\[tenantId, contactId, type, occurredAt\]\)/);
  });

  it('o banco só aceita os tipos do contrato, com vinculoIds e sem campo de nome, CPF ou telefone no payload', () => {
    const table = tableSql('integration_feedback_events');
    const allowed = [...(table.match(/"type" IN \(([^)]*)\)/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(([, type]) => type);
    expect(allowed.sort()).toEqual(Object.keys(FEEDBACK_TYPES).sort());
    expect(table).toMatch(/jsonb_typeof\("payload"->'vinculoIds'\) = 'array' AND jsonb_array_length\("payload"->'vinculoIds'\) > 0/);
    const banned = [...(table.match(/"payload" \?\| ARRAY\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(([, key]) => key);
    expect(banned).toEqual(expect.arrayContaining(['name', 'fullName', 'cpf', 'document', 'phone', 'phoneE164', 'phones', 'email']));
    // Do telefone, no máximo os 4 últimos dígitos.
    expect(table).toContain(`("payload"->>'phoneLast4') ~ '^[0-9]{4}$'`);
    expect([...sqlColumns('integration_feedback_events').keys()].filter((name) => /phone|cpf|document|name/i.test(name))).toEqual([]);
  });

  it('negócio fechado no lead: dinheiro em centavos INTEGER (nunca float), sem varrer nem reescrever a tabela', () => {
    for (const [column, type] of [
      ['dealProduct', 'TEXT'],
      ['dealInstallmentCents', 'INTEGER'],
      ['dealReleasedCents', 'INTEGER'],
      ['dealTermMonths', 'INTEGER'],
      ['dealBank', 'TEXT'],
    ] as const) {
      expect(sql).toMatch(new RegExp(`ADD COLUMN "${column}" ${type}[,;]`));
      expect(modelBody('Lead')).toMatch(new RegExp(`${column}\\s+${type === 'INTEGER' ? 'Int' : 'String'}\\?`));
    }
    expect(sql).not.toMatch(/DOUBLE PRECISION|\bREAL\b|\bFLOAT|NUMERIC|DECIMAL/i);
    // Colunas anuláveis sem default e CHECKs NOT VALID: nada de reescrita nem de varredura em "leads".
    expect(sql).not.toMatch(/ADD COLUMN "[^"]+" \w+(\(\d+\))? (NOT NULL|DEFAULT)/);
    const leadChecks = [...sql.matchAll(/ADD CONSTRAINT "(leads_[^"]+)" CHECK \([^\n]+\)( NOT VALID)?[,;]/g)];
    expect(leadChecks.map(([, name]) => name)).toEqual(['leads_dealInstallmentCents_check', 'leads_dealReleasedCents_check', 'leads_dealTermMonths_check']);
    expect(leadChecks.every(([, , notValid]) => notValid === ' NOT VALID')).toBe(true);
    // O motivo de perda continua na coluna de texto que já existia; os códigos aceitos são os do contrato.
    expect(sql).not.toContain('lostReason');
    const contractCodes: Record<LossReasonCode, true> = {
      sem_interesse: true,
      orcamento: true,
      concorrencia: true,
      documentacao: true,
      numero_errado: true,
      sem_margem: true,
      falecido: true,
      outro: true,
    };
    expect([...LOSS_REASON_CODES].sort()).toEqual(Object.keys(contractCodes).sort());
  });

  it('pedido de nova leitura no vínculo; o teto diário do tenant é configuração, sem coluna nova', () => {
    expect(sql).toMatch(/ALTER TABLE "contact_vinculos"\s+ADD COLUMN "refreshRequestedAt" TIMESTAMPTZ\(3\);/);
    expect(modelBody('ContactVinculo')).toMatch(/refreshRequestedAt\s+DateTime\?\s+@db\.Timestamptz\(3\)/);
    // O teto é configuração (tenants.settings.outreach.limits), sem coluna nova: padrão 80.
    expect(DEFAULT_OUTREACH_LIMITS.tenantDailyCap).toBe(80);
  });

  it('índice do teto diário em outreach_events: migração própria, CONCURRENTLY, um único comando e fora de transação', () => {
    const folders = readdirSync(path.join(prismaDir, 'migrations')).filter((name) => /^\d{14}_/.test(name)).sort();
    expect(folders.indexOf(INDEX_MIGRATION)).toBe(folders.indexOf(MIGRATION) + 1);
    // Na migração transacional não sobra índice em tabela que já recebe escritas (bloquearia os envios).
    expect(sql).not.toContain('outreach_events');
    expect(rawSql).not.toMatch(/^CREATE INDEX[^\n]*"outreach_events"/m);

    const statements = rawIndexSql
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean);
    // Com mais de um comando o Prisma os envia juntos e o PostgreSQL os trata como transação: CONCURRENTLY falharia.
    expect(statements).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "outreach_events_tenantId_type_createdAt_idx" ON "outreach_events"("tenantId", "type", "createdAt")',
    ]);
    expect(statements.join(' ')).not.toMatch(/\b(BEGIN|COMMIT|START TRANSACTION)\b/i);
    expect(modelBody('OutreachEvent')).toMatch(/@@index\(\[tenantId, type, createdAt\]\)/);
    // O arquivo ensina a recuperar de um índice inválido e a desfazer.
    expect(rawIndexSql).toContain('DROP INDEX CONCURRENTLY IF EXISTS "outreach_events_tenantId_type_createdAt_idx";');
    expect(rawIndexSql).toContain(`prisma migrate resolve --rolled-back ${INDEX_MIGRATION}`);
  });

  it('não altera dados nem enums existentes, e o rollback desfaz tudo o que foi criado', () => {
    expect(sql).not.toMatch(/\bUPDATE "|\bDELETE FROM|INSERT INTO|ALTER TYPE|DROP /);
    const altered = [...new Set([...sql.matchAll(/ALTER TABLE "(\w+)"/g)].map(([, table]) => table))].sort();
    expect(altered).toEqual(['contact_vinculos', 'leads']);
    const indexed = [...new Set([...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"/g)].map(([, table]) => table))].sort();
    expect(indexed).toEqual(['integration_feedback_events']);
    for (const statement of [
      'DROP TABLE "integration_feedback_events";',
      'ALTER TABLE "contact_vinculos" DROP COLUMN "refreshRequestedAt";',
      'ALTER TABLE "leads" DROP COLUMN "dealProduct";',
      'ALTER TABLE "leads" DROP COLUMN "dealInstallmentCents";',
      'ALTER TABLE "leads" DROP COLUMN "dealReleasedCents";',
      'ALTER TABLE "leads" DROP COLUMN "dealTermMonths";',
      'ALTER TABLE "leads" DROP COLUMN "dealBank";',
    ]) {
      expect(rollback).toContain(statement);
    }
  });
});

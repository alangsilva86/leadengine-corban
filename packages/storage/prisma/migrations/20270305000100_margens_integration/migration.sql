-- Integração Margens → LeadEngine (ingestão de vínculo, margem, contato e supressão).
--
-- Contrato: apps/api/src/services/integrations/margens/contract.ts. Esta migração só cria a estrutura; sem
-- credencial cadastrada nenhuma requisição assinada é aceita e nada muda para quem não usa a integração.
--
--   * integration_credentials — credencial por tenant. "keyId" (único) identifica o tenant da requisição
--                               assinada; o segredo HMAC fica cifrado (AES-256-GCM, chave só no ambiente:
--                               INTEGRATION_CREDENTIALS_ENCRYPTION_KEY) em "secretCiphertext". Revogação
--                               preenche "revokedAt"; nada é apagado pela aplicação.
--   * contact_vinculos        — vínculo funcional (matrícula × convênio) de um contato. Único por
--                               tenant + origem + id externo. Sem CPF: só a máscara e a "personKey"
--                               (HMAC do CPF calculado na origem), indexada por tenant para achar os
--                               outros vínculos da mesma pessoa.
--   * contact_vinculo_margins — margem vigente por vínculo e produto, em centavos INTEGER (nunca float).
--                               NULL = o portal não exibiu o valor.
--   * contacts."deceasedAt"   — óbito informado pela integração.
--   * "SuppressionReason"     — novo valor DECEASED (a API não remove entradas com esse motivo).
--
-- Segurança em produção:
--   * Tudo roda em UMA transação.
--   * ALTER TYPE ... ADD VALUE dentro de transação exige PostgreSQL ≥ 12. O valor novo NÃO é usado nesta
--     migração (não poderia, antes do COMMIT), só passa a existir.
--   * Tabelas novas e vazias: CREATE TABLE/INDEX não bloqueiam tabelas existentes. As FKs para "tenants" e
--     "contacts" pedem só um lock breve nessas tabelas (não há linhas a validar).
--   * ADD COLUMN em "contacts" sem default (coluna anulável) não reescreve a tabela; o lock ACCESS EXCLUSIVE
--     dura só a alteração do catálogo.
--   * Nenhum índice é criado em tabela existente e não há UPDATE/backfill.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Supressão por óbito
-- ---------------------------------------------------------------------------
ALTER TYPE "SuppressionReason" ADD VALUE IF NOT EXISTS 'DECEASED';

-- ---------------------------------------------------------------------------
-- 2. contacts: data do óbito informado pela integração
-- ---------------------------------------------------------------------------
ALTER TABLE "contacts"
  ADD COLUMN "deceasedAt" TIMESTAMPTZ(3);

-- ---------------------------------------------------------------------------
-- 3. integration_credentials (segredo cifrado; revogação = "revokedAt")
-- ---------------------------------------------------------------------------
CREATE TABLE "integration_credentials" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'margens',
  "keyId" TEXT NOT NULL,
  "secretCiphertext" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMP(3),
  "revokedById" TEXT,
  "lastUsedAt" TIMESTAMP(3),
  CONSTRAINT "integration_credentials_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_credentials_secretCiphertext_check" CHECK ("secretCiphertext" LIKE 'v1.%'),
  CONSTRAINT "integration_credentials_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "integration_credentials_keyId_key" ON "integration_credentials"("keyId");
CREATE INDEX "integration_credentials_tenantId_provider_createdAt_idx" ON "integration_credentials"("tenantId", "provider", "createdAt");

-- ---------------------------------------------------------------------------
-- 4. contact_vinculos (um por tenant + origem + id externo)
-- ---------------------------------------------------------------------------
CREATE TABLE "contact_vinculos" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'margens',
  "externalId" TEXT NOT NULL,
  "convenioId" TEXT NOT NULL,
  "convenioName" TEXT NOT NULL,
  "orgSeen" TEXT NOT NULL,
  "matricula" TEXT NOT NULL,
  "nameSeen" TEXT NOT NULL,
  "cpfMasked" TEXT,
  "personKey" TEXT,
  "bondType" TEXT,
  "situation" TEXT,
  "admissionDate" DATE,
  "lotacao" TEXT,
  "observedAt" TIMESTAMPTZ(3) NOT NULL,
  "handedOffAt" TIMESTAMPTZ(3),
  "contactsSource" TEXT,
  "contactsEnrichedAt" TIMESTAMPTZ(3),
  "contactsExpiresAt" TIMESTAMPTZ(3),
  "contactsExpiredAt" TIMESTAMPTZ(3),
  "suppressedAt" TIMESTAMPTZ(3),
  "suppressionReason" TEXT,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "contact_vinculos_pkey" PRIMARY KEY ("id"),
  -- A máscara nunca tem os 11 dígitos: no máximo os 6 do meio (•••.DDD.DDD-••).
  CONSTRAINT "contact_vinculos_cpfMasked_check" CHECK ("cpfMasked" IS NULL OR length(regexp_replace("cpfMasked", '[^0-9]', '', 'g')) <= 6),
  CONSTRAINT "contact_vinculos_suppressionReason_check" CHECK ("suppressionReason" IS NULL OR "suppressionReason" IN ('DO_NOT_CONTACT', 'DECEASED')),
  CONSTRAINT "contact_vinculos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "contact_vinculos_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "contact_vinculos_tenantId_source_externalId_key" ON "contact_vinculos"("tenantId", "source", "externalId");
CREATE INDEX "contact_vinculos_tenantId_personKey_idx" ON "contact_vinculos"("tenantId", "personKey");
CREATE INDEX "contact_vinculos_tenantId_contactId_idx" ON "contact_vinculos"("tenantId", "contactId");

-- ---------------------------------------------------------------------------
-- 5. contact_vinculo_margins (uma linha por vínculo + produto; centavos inteiros)
-- ---------------------------------------------------------------------------
CREATE TABLE "contact_vinculo_margins" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "vinculoId" TEXT NOT NULL,
  "product" TEXT NOT NULL,
  "totalCents" INTEGER,
  "reservedCents" INTEGER,
  "availableCents" INTEGER,
  "availability" TEXT NOT NULL,
  "referencePeriod" TEXT,
  "observedAt" TIMESTAMPTZ(3) NOT NULL,
  "sourceOrigin" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "contact_vinculo_margins_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contact_vinculo_margins_referencePeriod_check" CHECK ("referencePeriod" IS NULL OR "referencePeriod" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT "contact_vinculo_margins_vinculoId_fkey" FOREIGN KEY ("vinculoId") REFERENCES "contact_vinculos"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "contact_vinculo_margins_vinculoId_product_key" ON "contact_vinculo_margins"("vinculoId", "product");
CREATE INDEX "contact_vinculo_margins_tenantId_vinculoId_idx" ON "contact_vinculo_margins"("tenantId", "vinculoId");

COMMIT;

-- ---------------------------------------------------------------------------
-- Rollback manual (não executado). Apaga vínculos, margens e credenciais (revogue as chaves no Margens antes)
-- e a data de óbito. O valor DECEASED do enum NÃO sai (o PostgreSQL não remove valor de enum), e o cliente
-- Prisma da versão anterior não o conhece: antes de voltar, exporte e apague as entradas de
-- "suppression_entries" com esse motivo — os telefones deixam de estar suprimidos por óbito. Remova a linha
-- desta migração de "_prisma_migrations" e faça o deploy da versão anterior.
--
-- BEGIN;
-- DROP TABLE "contact_vinculo_margins";
-- DROP TABLE "contact_vinculos";
-- DROP TABLE "integration_credentials";
-- ALTER TABLE "contacts" DROP COLUMN "deceasedAt";
-- DELETE FROM "suppression_entries" WHERE "reason" = 'DECEASED';
-- COMMIT;

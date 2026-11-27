-- Proteções de prospecção pelo WhatsApp ("outreach guardrails").
--
-- Regras e fundamentos: docs/outreach-guardrails.md. Esta migração só cria a estrutura; o
-- comportamento padrão não muda (tenants.settings.outreach.enabled ausente = desligado = só
-- respostas na janela de 24 h, como antes).
--
--   * contact_consents     — base legal/consentimento por contato (LGPD arts. 7º e 8º). Somente
--                            inserção: a revogação preenche "revokedAt", nada é apagado pela aplicação.
--   * suppression_entries  — lista de supressão por telefone (sha256 dos dígitos E.164 + 4 últimos
--                            dígitos para exibição), por tenant, todas as instâncias. Opt-out "SAIR",
--                            Não Me Perturbe, listas estaduais, bloqueio manual, número inválido,
--                            reclamação. Sem FK para contacts de propósito: o opt-out sobrevive à
--                            exclusão/reimportação do contato.
--   * outreach_events      — trilha de auditoria (somente inserção) e base das contagens de orçamento
--                            diário e ritmo por instância (índice por tenant/instância/tipo/data).
--                            SUPPRESSION_REMOVED registra a saída de um número da lista (novo
--                            consentimento que derruba o OPT_OUT, ou exclusão manual).
--   * contacts             — "isInssBeneficiary" (default false) e "inssBenefitGrantedAt" (DDB).
--
-- O estado de restrição/cota de cada número fica em whatsapp_instances.metadata.outreach (JSON,
-- sem migração) e as configurações em tenants.settings.outreach (JSON, sem migração).
--
-- Segurança em produção:
--   * Tudo roda em UMA transação.
--   * Tabelas novas e vazias: CREATE TABLE/INDEX não bloqueiam tabelas existentes.
--   * ADD COLUMN em "contacts" com default constante (PostgreSQL ≥ 11) não reescreve a tabela; o lock
--     ACCESS EXCLUSIVE dura só a alteração do catálogo.
--   * Nenhum índice é criado em "messages" (tabela grande): as contagens usam "outreach_events".

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Enums
-- ---------------------------------------------------------------------------
CREATE TYPE "ConsentLegalBasis" AS ENUM ('CONSENT', 'LEGITIMATE_INTEREST', 'CONTRACT');

CREATE TYPE "ConsentSourceType" AS ENUM ('DIRECT', 'PARTNER', 'INBOUND');

CREATE TYPE "SuppressionReason" AS ENUM (
  'OPT_OUT',
  'NAO_ME_PERTURBE',
  'STATE_LIST',
  'MANUAL',
  'INVALID_NUMBER',
  'COMPLAINT'
);

CREATE TYPE "OutreachEventType" AS ENUM (
  'FIRST_CONTACT_SENT',
  'REENGAGEMENT_SENT',
  'BLOCKED',
  'OPT_OUT_RECEIVED',
  'SUPPRESSION_ADDED',
  'SUPPRESSION_REMOVED',
  'RESTRICTION_DETECTED',
  'RESTRICTION_CLEARED',
  'CAP_WARNING'
);

-- ---------------------------------------------------------------------------
-- 2. contacts: beneficiário do INSS (IN PRES/INSS 138/2022, art. 35)
-- ---------------------------------------------------------------------------
ALTER TABLE "contacts"
  ADD COLUMN "isInssBeneficiary" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "inssBenefitGrantedAt" TIMESTAMPTZ(3);

-- ---------------------------------------------------------------------------
-- 3. contact_consents (somente inserção; revogação = "revokedAt")
-- ---------------------------------------------------------------------------
CREATE TABLE "contact_consents" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "legalBasis" "ConsentLegalBasis" NOT NULL,
  "sourceType" "ConsentSourceType" NOT NULL,
  "source" TEXT NOT NULL,
  "collectedAt" TIMESTAMP(3) NOT NULL,
  "consentText" TEXT NOT NULL,
  "consentVersion" TEXT,
  "evidenceUrl" TEXT,
  "recordedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "contact_consents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contact_consents_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "contact_consents_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "contact_consents_tenantId_contactId_createdAt_idx" ON "contact_consents"("tenantId", "contactId", "createdAt");

-- ---------------------------------------------------------------------------
-- 4. suppression_entries (telefone só como hash; uma linha por motivo)
-- ---------------------------------------------------------------------------
CREATE TABLE "suppression_entries" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "phoneHash" TEXT NOT NULL,
  "phoneLast4" TEXT NOT NULL,
  "reason" "SuppressionReason" NOT NULL,
  "source" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  CONSTRAINT "suppression_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "suppression_entries_phoneHash_check" CHECK ("phoneHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "suppression_entries_phoneLast4_check" CHECK ("phoneLast4" ~ '^[0-9]{1,4}$'),
  CONSTRAINT "suppression_entries_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "suppression_entries_tenantId_phoneHash_reason_key" ON "suppression_entries"("tenantId", "phoneHash", "reason");
CREATE INDEX "suppression_entries_tenantId_createdAt_idx" ON "suppression_entries"("tenantId", "createdAt");

-- ---------------------------------------------------------------------------
-- 5. outreach_events (auditoria; contagens de orçamento/ritmo)
--    contactId/instanceId/messageId sem FK: a auditoria sobrevive à exclusão desses registros.
-- ---------------------------------------------------------------------------
CREATE TABLE "outreach_events" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "contactId" TEXT,
  "instanceId" TEXT,
  "messageId" TEXT,
  "type" "OutreachEventType" NOT NULL,
  "code" TEXT,
  "details" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outreach_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outreach_events_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "outreach_events_tenantId_instanceId_type_createdAt_idx" ON "outreach_events"("tenantId", "instanceId", "type", "createdAt");
CREATE INDEX "outreach_events_tenantId_contactId_createdAt_idx" ON "outreach_events"("tenantId", "contactId", "createdAt");

COMMIT;

-- ---------------------------------------------------------------------------
-- Rollback manual (não executado). Apaga as tabelas novas (perde consentimentos, opt-outs e a
-- auditoria — exporte antes se precisar guardar a prova de consentimento/opt-out) e as colunas
-- do INSS. Remova a linha desta migração de "_prisma_migrations" e faça o deploy da versão anterior.
-- As chaves "outreach" em tenants.settings e whatsapp_instances.metadata são ignoradas pela versão
-- anterior e podem ficar.
--
-- BEGIN;
-- DROP TABLE "outreach_events";
-- DROP TABLE "suppression_entries";
-- DROP TABLE "contact_consents";
-- ALTER TABLE "contacts" DROP COLUMN "inssBenefitGrantedAt", DROP COLUMN "isInssBeneficiary";
-- DROP TYPE "OutreachEventType";
-- DROP TYPE "SuppressionReason";
-- DROP TYPE "ConsentSourceType";
-- DROP TYPE "ConsentLegalBasis";
-- COMMIT;

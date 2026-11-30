-- Simulação de crédito consignado (empréstimo pela Tabela Price) e tabelas de taxa do tenant.
--
-- Cálculo e limites: packages/contracts/src/credit-simulation.ts. Regras (margem, margem desatualizada, vínculo
-- suprimido, óbito): apps/api/src/services/simulations/. Esta migração só cria a estrutura: sem simulação gravada
-- nada muda para ninguém.
--
--   * credit_rate_tables — lista de taxas que o ADMIN do tenant mantém (nome, banco opcional, taxa mensal em
--                          pontos-base, prazo mínimo e máximo, ativa). Não há integração com banco. Nome único por
--                          tenant.
--   * credit_simulations — uma simulação de UM vínculo e UM produto: entradas (parcela, prazo, taxa), resultado
--                          (valor liberado, total pago, juros), a margem livre e a data da leitura usadas, se a
--                          leitura já estava desatualizada (> 30 dias), tabela/banco (cópia do nome) e autor.
--                          Dinheiro em centavos INTEGER (nunca float); taxa em pontos-base INTEGER.
--                          IMUTÁVEL: nova simulação = novo registro. O gatilho "credit_simulations_immutable"
--                          recusa qualquer UPDATE, com uma única exceção — "leadId" e "rateTableId" podem passar a
--                          NULL, que é o que as FKs ON DELETE SET NULL fazem quando o lead ou a tabela de taxa é
--                          apagado. DELETE continua permitido (exclusão do contato/tenant em cascata).
--                          Os CHECKs repetem no banco as regras que não podem falhar: a parcela nunca passa da
--                          margem usada, o total é parcela × prazo e os juros são total − liberado.
--
-- Segurança em produção:
--   * Tudo roda em UMA transação.
--   * Tabelas novas e vazias: CREATE TABLE/INDEX não bloqueiam tabelas existentes. As FKs para "tenants",
--     "contacts", "contact_vinculos" e "leads" pedem só um lock breve nessas tabelas (não há linhas a validar).
--   * Nenhuma tabela existente é alterada, nenhum índice é criado em tabela existente e não há UPDATE/backfill
--     nem mudança em enum.
--   * CREATE FUNCTION ... LANGUAGE plpgsql e EXECUTE FUNCTION exigem PostgreSQL ≥ 11 (já usados em
--     20260201000000_contact_primary_sync).

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. credit_rate_tables (tabelas de taxa do tenant)
-- ---------------------------------------------------------------------------
CREATE TABLE "credit_rate_tables" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "bank" TEXT,
  "monthlyRateBps" INTEGER NOT NULL,
  "minTermMonths" INTEGER NOT NULL,
  "maxTermMonths" INTEGER NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdById" TEXT,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "credit_rate_tables_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_rate_tables_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 120),
  CONSTRAINT "credit_rate_tables_monthlyRateBps_check" CHECK ("monthlyRateBps" BETWEEN 0 AND 1000),
  CONSTRAINT "credit_rate_tables_term_check" CHECK ("minTermMonths" >= 1 AND "maxTermMonths" <= 180 AND "minTermMonths" <= "maxTermMonths"),
  CONSTRAINT "credit_rate_tables_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "credit_rate_tables_tenantId_name_key" ON "credit_rate_tables"("tenantId", "name");

-- ---------------------------------------------------------------------------
-- 2. credit_simulations (imutável; centavos inteiros)
-- ---------------------------------------------------------------------------
CREATE TABLE "credit_simulations" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "vinculoId" TEXT NOT NULL,
  "leadId" TEXT,
  "product" TEXT NOT NULL,
  "installmentCents" INTEGER NOT NULL,
  "termMonths" INTEGER NOT NULL,
  "monthlyRateBps" INTEGER NOT NULL,
  "releasedCents" INTEGER NOT NULL,
  "totalPaidCents" INTEGER NOT NULL,
  "totalInterestCents" INTEGER NOT NULL,
  "marginAvailableCents" INTEGER NOT NULL,
  "marginObservedAt" TIMESTAMPTZ(3) NOT NULL,
  "marginStale" BOOLEAN NOT NULL DEFAULT false,
  "rateTableId" TEXT,
  "rateTableName" TEXT,
  "bank" TEXT,
  "createdById" TEXT,
  "createdByName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "credit_simulations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_simulations_product_check" CHECK ("product" IN (
    'PAYROLL_LOAN',
    'CREDIT_CARD',
    'BENEFIT_PURCHASE',
    'BENEFIT_WITHDRAWAL',
    'BENEFIT',
    'EVENTUAL'
  )),
  CONSTRAINT "credit_simulations_installmentCents_check" CHECK ("installmentCents" BETWEEN 1 AND 10000000),
  CONSTRAINT "credit_simulations_termMonths_check" CHECK ("termMonths" BETWEEN 1 AND 180),
  CONSTRAINT "credit_simulations_monthlyRateBps_check" CHECK ("monthlyRateBps" BETWEEN 0 AND 1000),
  -- A parcela é o desconto mensal em folha: nunca passa da margem livre usada na simulação.
  CONSTRAINT "credit_simulations_margin_check" CHECK ("marginAvailableCents" >= 1 AND "installmentCents" <= "marginAvailableCents"),
  -- Coerência do resultado (parcela × prazo ≤ 1.800.000.000: cabe em INTEGER).
  CONSTRAINT "credit_simulations_totalPaidCents_check" CHECK ("totalPaidCents" = "installmentCents" * "termMonths"),
  CONSTRAINT "credit_simulations_releasedCents_check" CHECK ("releasedCents" BETWEEN 0 AND "totalPaidCents"),
  CONSTRAINT "credit_simulations_totalInterestCents_check" CHECK ("totalInterestCents" = "totalPaidCents" - "releasedCents"),
  CONSTRAINT "credit_simulations_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "credit_simulations_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "credit_simulations_vinculoId_fkey" FOREIGN KEY ("vinculoId") REFERENCES "contact_vinculos"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "credit_simulations_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "credit_simulations_rateTableId_fkey" FOREIGN KEY ("rateTableId") REFERENCES "credit_rate_tables"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "credit_simulations_tenantId_contactId_createdAt_idx" ON "credit_simulations"("tenantId", "contactId", "createdAt");
CREATE INDEX "credit_simulations_tenantId_vinculoId_createdAt_idx" ON "credit_simulations"("tenantId", "vinculoId", "createdAt");
CREATE INDEX "credit_simulations_leadId_idx" ON "credit_simulations"("leadId");
CREATE INDEX "credit_simulations_rateTableId_idx" ON "credit_simulations"("rateTableId");

-- ---------------------------------------------------------------------------
-- 3. Imutabilidade: UPDATE só passa quando a única mudança é "leadId" e/ou "rateTableId" virando NULL
-- ---------------------------------------------------------------------------
CREATE FUNCTION "credit_simulations_block_update"() RETURNS TRIGGER AS $$
BEGIN
  IF ((to_jsonb(NEW) - 'leadId'::text) - 'rateTableId'::text) IS DISTINCT FROM ((to_jsonb(OLD) - 'leadId'::text) - 'rateTableId'::text)
     OR (NEW."leadId" IS NOT NULL AND NEW."leadId" IS DISTINCT FROM OLD."leadId")
     OR (NEW."rateTableId" IS NOT NULL AND NEW."rateTableId" IS DISTINCT FROM OLD."rateTableId")
  THEN
    RAISE EXCEPTION 'credit_simulations: a simulação é imutável; registre uma nova simulação'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "credit_simulations_immutable"
BEFORE UPDATE ON "credit_simulations"
FOR EACH ROW EXECUTE FUNCTION "credit_simulations_block_update"();

COMMIT;

-- ---------------------------------------------------------------------------
-- Rollback manual (não executado). Apaga TODAS as simulações e as tabelas de taxa do tenant (exporte antes, se
-- precisar). Os eventos `simulation.created` já gravados em "integration_feedback_events" continuam lá (o tipo já
-- era aceito pelo CHECK daquela tabela). Remova a linha desta migração de "_prisma_migrations" e faça o deploy da
-- versão anterior.
--
-- BEGIN;
-- DROP TRIGGER "credit_simulations_immutable" ON "credit_simulations";
-- DROP FUNCTION "credit_simulations_block_update"();
-- DROP TABLE "credit_simulations";
-- DROP TABLE "credit_rate_tables";
-- COMMIT;

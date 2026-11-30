-- Integração LeadEngine → Margens (fila de retorno) e o que ela exige do funil e do outreach.
--
-- Contrato: apps/api/src/services/integrations/margens/contract.ts ("LeadEngine → Margens"). O Margens BUSCA a
-- fila (GET /api/integrations/margens/feedback); o LeadEngine nunca chama o Margens. Esta migração só cria a
-- estrutura: sem vínculo vindo do Margens nenhum evento é gravado e nada muda para quem não usa a integração.
--
--   * integration_feedback_events — fila de retorno por tenant. "id" é o id estável do evento (UUID gerado na
--                                   emissão; o Margens deduplica por ele). "seq" é o cursor crescente POR TENANT
--                                   e nasce NULL: quem o atribui é a leitura da fila, sob lock por tenant, só a
--                                   linhas já confirmadas (COMMIT). Assim uma transação que confirma depois recebe
--                                   sempre um "seq" maior que o de qualquer página já entregue — o leitor nunca
--                                   pula linha confirmada fora de ordem. "payload" é o `data` do contrato (com
--                                   `vinculoIds`); não leva nome, CPF nem telefone (no máximo `phoneLast4`).
--                                   "contactId" e "ref" são internos (limite de 24 h e idempotência da emissão) e
--                                   nunca saem na resposta.
--   * contact_vinculos."refreshRequestedAt" — pedido de nova leitura de margem feito pelo atendente; é limpo
--                                   quando chega um `vinculo.margin_updated` mais novo.
--   * leads."deal*"               — negócio fechado (produto, parcela, valor liberado, prazo, banco). Dinheiro em
--                                   centavos INTEGER (nunca float). É daqui que saem os valores do `deal.won`.
--   * outreach_events             — o índice por tenant + tipo + data (teto diário de primeiros contatos do tenant)
--                                   NÃO é criado aqui: a tabela já existe e recebe escritas, então ele vai em
--                                   20270306000200_outreach_events_tenant_type_index, com CREATE INDEX CONCURRENTLY
--                                   (que não roda dentro de transação).
--
-- Segurança em produção:
--   * Tudo roda em UMA transação.
--   * Tabela nova e vazia: CREATE TABLE/INDEX não bloqueiam tabelas existentes; a FK para "tenants" pede só um
--     lock breve.
--   * ADD COLUMN em "leads" e "contact_vinculos" sem default (colunas anuláveis) não reescreve a tabela. Os CHECK
--     de "leads" entram como NOT VALID: valem para toda escrita nova e não varrem as linhas existentes (as
--     colunas acabaram de nascer NULL em todas).
--   * Nenhum índice é criado em tabela existente (o de "outreach_events" está na migração seguinte, sem bloqueio).
--   * Não há UPDATE/backfill nem mudança em enum.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. integration_feedback_events (fila de retorno; "seq" atribuído na leitura)
-- ---------------------------------------------------------------------------
CREATE TABLE "integration_feedback_events" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'margens',
  "seq" BIGINT,
  "type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "contactId" TEXT,
  "ref" TEXT,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "integration_feedback_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_feedback_events_seq_check" CHECK ("seq" IS NULL OR "seq" > 0),
  CONSTRAINT "integration_feedback_events_type_check" CHECK ("type" IN (
    'outreach.sent',
    'contact.replied',
    'lead.stage_changed',
    'contact.opted_out',
    'contact.invalid_number',
    'simulation.created',
    'deal.won',
    'margin.refresh_requested'
  )),
  -- Todo evento diz a quais vínculos se aplica.
  CONSTRAINT "integration_feedback_events_vinculoIds_check" CHECK (
    jsonb_typeof("payload") = 'object' AND jsonb_typeof("payload"->'vinculoIds') = 'array' AND jsonb_array_length("payload"->'vinculoIds') > 0
  ),
  -- Rede de segurança: o payload não tem campo de nome, CPF, telefone ou e-mail; do telefone, só os 4 últimos dígitos.
  CONSTRAINT "integration_feedback_events_no_pii_check" CHECK (
    NOT ("payload" ?| ARRAY['name', 'fullName', 'nameSeen', 'cpf', 'cpfMasked', 'document', 'phone', 'phoneE164', 'phones', 'email', 'emails'])
    AND (NOT ("payload" ? 'phoneLast4') OR ("payload"->>'phoneLast4') ~ '^[0-9]{4}$')
  ),
  CONSTRAINT "integration_feedback_events_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- Cursor: único por tenant; as linhas ainda sem "seq" (NULL não colide) são achadas por este mesmo índice.
CREATE UNIQUE INDEX "integration_feedback_events_tenantId_provider_seq_key" ON "integration_feedback_events"("tenantId", "provider", "seq");
-- Idempotência da emissão: o mesmo fato (mensagem, atividade do lead, entrada de supressão) não entra duas vezes.
CREATE UNIQUE INDEX "integration_feedback_events_tenantId_provider_type_ref_key" ON "integration_feedback_events"("tenantId", "provider", "type", "ref");
-- "No máximo um contact.replied por contato a cada 24 h".
CREATE INDEX "integration_feedback_events_tenantId_contactId_type_occurredAt_idx" ON "integration_feedback_events"("tenantId", "contactId", "type", "occurredAt");

-- ---------------------------------------------------------------------------
-- 2. contact_vinculos: pedido de nova leitura de margem
-- ---------------------------------------------------------------------------
ALTER TABLE "contact_vinculos"
  ADD COLUMN "refreshRequestedAt" TIMESTAMPTZ(3);

-- ---------------------------------------------------------------------------
-- 3. leads: negócio fechado (centavos inteiros)
-- ---------------------------------------------------------------------------
ALTER TABLE "leads"
  ADD COLUMN "dealProduct" TEXT,
  ADD COLUMN "dealInstallmentCents" INTEGER,
  ADD COLUMN "dealReleasedCents" INTEGER,
  ADD COLUMN "dealTermMonths" INTEGER,
  ADD COLUMN "dealBank" TEXT;
ALTER TABLE "leads"
  ADD CONSTRAINT "leads_dealInstallmentCents_check" CHECK ("dealInstallmentCents" IS NULL OR "dealInstallmentCents" >= 0) NOT VALID,
  ADD CONSTRAINT "leads_dealReleasedCents_check" CHECK ("dealReleasedCents" IS NULL OR "dealReleasedCents" >= 0) NOT VALID,
  ADD CONSTRAINT "leads_dealTermMonths_check" CHECK ("dealTermMonths" IS NULL OR "dealTermMonths" BETWEEN 1 AND 600) NOT VALID;

COMMIT;

-- ---------------------------------------------------------------------------
-- Rollback manual (não executado). Apaga a fila de retorno (o que o Margens ainda não buscou se perde: confira o
-- cursor dele antes), os pedidos de nova leitura e os campos do negócio fechado. Os códigos de motivo de perda já
-- gravados em "leads"."lostReason" continuam lá (a coluna é texto e já existia). Remova a linha desta migração de
-- "_prisma_migrations" e faça o deploy da versão anterior.
--
-- BEGIN;
-- ALTER TABLE "leads" DROP CONSTRAINT "leads_dealInstallmentCents_check";
-- ALTER TABLE "leads" DROP CONSTRAINT "leads_dealReleasedCents_check";
-- ALTER TABLE "leads" DROP CONSTRAINT "leads_dealTermMonths_check";
-- ALTER TABLE "leads" DROP COLUMN "dealProduct";
-- ALTER TABLE "leads" DROP COLUMN "dealInstallmentCents";
-- ALTER TABLE "leads" DROP COLUMN "dealReleasedCents";
-- ALTER TABLE "leads" DROP COLUMN "dealTermMonths";
-- ALTER TABLE "leads" DROP COLUMN "dealBank";
-- ALTER TABLE "contact_vinculos" DROP COLUMN "refreshRequestedAt";
-- DROP TABLE "integration_feedback_events";
-- COMMIT;

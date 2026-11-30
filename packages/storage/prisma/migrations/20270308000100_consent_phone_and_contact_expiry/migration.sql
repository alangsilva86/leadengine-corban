-- Consentimento preso ao telefone e apoio ao vencimento do contato vindo do Margens.
--
--   * contact_consents."phoneHash" / "phoneLast4" — o telefone PARA O QUAL o aceite foi dado: o mesmo sha256 dos
--                          dígitos E.164 usado na lista de supressão ("suppression_entries"."phoneHash") e os 4
--                          últimos dígitos para exibição. O aceite vale para um número, não para o contato: a política
--                          de envio só aceita um consentimento com telefone registrado quando ele é o telefone
--                          principal ATUAL do contato (services/outreach/policy.ts). Sem isso, trocar o telefone do
--                          contato — pelo CRM ou porque o contato de um vínculo venceu e outro número virou o
--                          principal — levava o aceite junto.
--                          Linhas antigas ficam com NULL e mantêm o comportamento anterior (valem para o contato):
--                          não há como saber, depois, para qual número o aceite foi dado, e inventar esse vínculo
--                          seria pior do que não tê-lo. Não há backfill.
--   * contact_vinculos   — índice por "contactsExpiresAt", para a rotina periódica que aplica o vencimento do contato
--                          (services/integrations/margens/contact-expiry.ts) achar os vínculos vencidos sem varrer a
--                          tabela.
--
-- Segurança em produção:
--   * Tudo roda em UMA transação.
--   * ADD COLUMN em "contact_consents" sem default (colunas anuláveis) não reescreve a tabela; o lock ACCESS
--     EXCLUSIVE dura só a alteração do catálogo. O CHECK entra como NOT VALID: vale para toda escrita nova e não
--     varre as linhas existentes (as colunas acabaram de nascer NULL em todas).
--   * CREATE INDEX em "contact_vinculos": a tabela nasce em 20270305000100_margens_integration, na MESMA entrega
--     desta migração — está vazia (ou quase) quando o índice é criado, então o bloqueio de escrita é desprezível.
--     Se esta migração for aplicada num ambiente em que a integração já roda há tempo, troque por uma migração só
--     com CREATE INDEX CONCURRENTLY, como em 20270306000200_outreach_events_tenant_type_index.
--   * Não há UPDATE/backfill nem mudança em enum.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. contact_consents: telefone para o qual o aceite foi dado
-- ---------------------------------------------------------------------------
ALTER TABLE "contact_consents"
  ADD COLUMN "phoneHash" TEXT,
  ADD COLUMN "phoneLast4" TEXT;
ALTER TABLE "contact_consents"
  ADD CONSTRAINT "contact_consents_phoneHash_check" CHECK (
    ("phoneHash" IS NULL AND "phoneLast4" IS NULL)
    OR ("phoneHash" ~ '^[0-9a-f]{64}$' AND "phoneLast4" ~ '^[0-9]{4}$')
  ) NOT VALID;

-- ---------------------------------------------------------------------------
-- 2. contact_vinculos: vencimento do contato
-- ---------------------------------------------------------------------------
CREATE INDEX "contact_vinculos_contactsExpiresAt_idx" ON "contact_vinculos"("contactsExpiresAt");

COMMIT;

-- ---------------------------------------------------------------------------
-- Rollback manual (não executado). Os consentimentos continuam existindo, mas voltam a valer para o contato inteiro
-- (o comportamento anterior): avalie antes se há contatos cujo telefone principal mudou depois do aceite. Remova a
-- linha desta migração de "_prisma_migrations" e faça o deploy da versão anterior.
--
-- BEGIN;
-- DROP INDEX "contact_vinculos_contactsExpiresAt_idx";
-- ALTER TABLE "contact_consents" DROP CONSTRAINT "contact_consents_phoneHash_check";
-- ALTER TABLE "contact_consents" DROP COLUMN "phoneHash";
-- ALTER TABLE "contact_consents" DROP COLUMN "phoneLast4";
-- COMMIT;

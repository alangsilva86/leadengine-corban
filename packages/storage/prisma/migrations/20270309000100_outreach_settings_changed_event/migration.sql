-- outreach_events: novo tipo SETTINGS_CHANGED, a trilha de mudanças de configuração de outreach que precisam de
-- auditoria — hoje, ligar/desligar a abordagem por legítimo interesse dos leads do Margens e trocar a referência do
-- parecer jurídico (PUT /api/outreach/settings, só ADMIN; ver docs/outreach-guardrails.md, seção 3.0.1). O evento
-- guarda só o código da mudança, o id do usuário, a data e a referência do parecer: nenhum dado pessoal.
--
-- Segurança em produção:
--   * Um único comando, sem BEGIN/COMMIT: ALTER TYPE ... ADD VALUE só altera o catálogo (não reescreve nem varre
--     "outreach_events") e, sozinho no arquivo, roda fora de transação em qualquer versão do PostgreSQL.
--   * IF NOT EXISTS: reaplicar não falha.
--   * Enquanto esta migração não roda, o código novo só perde o evento de auditoria (recordOutreachEvent registra a
--     falha em log e segue); quem ligou e quando continua gravado em "tenants"."settings".outreach.legalBasis.
--
-- Rollback manual (não executado): o PostgreSQL não remove valor de enum. Se precisar voltar, deixe o valor (o código
-- anterior não o usa) e remova a linha desta migração de "_prisma_migrations" só se for reaplicá-la.

ALTER TYPE "OutreachEventType" ADD VALUE IF NOT EXISTS 'SETTINGS_CHANGED';

-- Canais da Meta no enum de canal do ticket (docs/meta-channels.md).
--
-- Fica numa migração separada e SEM transação explícita: valores novos de enum não podem ser usados na mesma
-- transação que os criou (PostgreSQL), e a migração seguinte (meta_channels) já referencia o tipo.
-- ADD VALUE só acrescenta ao catálogo: não reescreve "tickets" nem bloqueia leituras/escritas por tempo relevante.

ALTER TYPE "ChannelType" ADD VALUE IF NOT EXISTS 'MESSENGER';
ALTER TYPE "ChannelType" ADD VALUE IF NOT EXISTS 'INSTAGRAM';

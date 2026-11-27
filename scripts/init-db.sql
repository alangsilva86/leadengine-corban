-- Inicialização do PostgreSQL (dev e produção via Docker Compose).
-- Roda só na criação do volume (docker-entrypoint-initdb.d). O schema vem das migrações do Prisma
-- (`pnpm run db:migrate:deploy`), que também criam as extensões de que precisam (ex.: unaccent).

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "unaccent";

-- Sem ALTER SYSTEM de log aqui: log_statement = 'all' gravaria todo SQL (com dados pessoais de contatos) no log
-- do servidor, e shared_preload_libraries só valeria após restart. Ajuste observabilidade no provedor do banco.

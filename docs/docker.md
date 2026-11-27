# Executando o stack Ticketz LeadEngine com Docker

Este guia mostra como subir PostgreSQL, Redis, migrações, API, broker WhatsApp e frontend usando o `docker-compose.yml` (desenvolvimento) e o `docker-compose.prod.yml` (produção) do repositório.

## 1. Pré-requisitos
- Docker e Docker Compose instalados
- Arquivo `.env` na raiz do repositório com as credenciais que deverão ser injetadas nos containers (fora do git e da imagem: `.gitignore`/`.dockerignore`). No `docker-compose.yml` ele é opcional; no `docker-compose.prod.yml` os segredos obrigatórios abortam o `up` se faltarem.
- TLS/proxy reverso ficam fora do Compose (ver `DEPLOY_GUIDE.md`, seção SSL/HTTPS).

## 2. Estrutura gerada automaticamente
Ao rodar o compose os seguintes serviços são criados:

| Serviço   | Porta host | Descrição |
|-----------|------------|-----------|
| postgres  | 5432       | Banco de dados PostgreSQL |
| redis     | 6379       | Cache / fila |
| migrate   | —          | One-off: `prisma migrate deploy` (alvo `migrate` do `apps/api/Dockerfile`); a API só sobe depois que ele termina com sucesso |
| api       | 4000       | API Ticketz (Node/Express) |
| whatsapp-broker | 4100 (só `127.0.0.1`) | Broker WhatsApp (Baileys, QR code) — `apps/whatsapp-broker`; em `docker-compose.prod.yml` não publica porta |
| web       | 5173       | Frontend Vite/React |

Volumes persistentes:
- `postgres_data` → dados do banco
- `redis_data` → dados do Redis
- `whatsapp_broker_data` → sessões e registro de instâncias do broker (`/data`); apagar o volume desconecta todos os números

Além disso, o arquivo `scripts/init-db.sql` é montado no container do Postgres (dev e produção) e só cria extensões; o schema vem das migrações do Prisma.

## 3. Configuração de variáveis
O `docker-compose.yml` lê variáveis do ambiente (ou de um arquivo `.env`, se você rodar `docker compose` na raiz). Exemplos mínimos:

```
PORT=4000
NODE_ENV=development
FRONTEND_URL=http://localhost:5173
CORS_ALLOWED_ORIGINS=http://localhost:5173,http://localhost:3000
DATABASE_URL=postgresql://ticketz:ticketz123@postgres:5432/ticketz
# Opcional: sem PgBouncer é a mesma URL (o Compose usa DATABASE_URL como padrão)
DATABASE_DIRECT_URL=postgresql://ticketz:ticketz123@postgres:5432/ticketz
DATABASE_SSL=false
REDIS_URL=redis://redis:6379
JWT_SECRET=troque-por-uma-chave-forte
# Broker WhatsApp interno: no Compose o padrão já é http://whatsapp-broker:4100
# (fora do Docker, rodando `pnpm --filter @leadengine/whatsapp-broker dev`: http://localhost:4100)
WHATSAPP_BROKER_URL=http://whatsapp-broker:4100
WHATSAPP_BROKER_API_KEY=<API_KEY>
WHATSAPP_WEBHOOK_API_KEY=<API_KEY_WEBHOOK_SE_DIFERENTE>
WHATSAPP_WEBHOOK_HMAC_SECRET=<SEGREDO_HMAC_WEBHOOK>
WHATSAPP_BROKER_TIMEOUT_MS=15000
WHATSAPP_VERIFY_TOKEN=<token_gerado_no_Meta>
LEAD_ENGINE_BROKER_BASE_URL=https://lead-engine.example.com
LEAD_ENGINE_BASIC_TOKEN=bGVhZC1...
RATE_LIMIT_WINDOW_MS=900000 # opcional (padrão: 15 minutos)
RATE_LIMIT_MAX_REQUESTS=100 # opcional (padrão: 100 requisições)
```

> Em produção substitua os defaults por credenciais reais e, se necessário, habilite SSL do banco (`DATABASE_SSL=true`).

> **Importante:** o Compose repassa as mesmas chaves ao serviço `whatsapp-broker`: `BROKER_API_KEY` = `WHATSAPP_BROKER_API_KEY`, `BROKER_WEBHOOK_API_KEY` = `WHATSAPP_WEBHOOK_API_KEY` (ou, se vazia, `WHATSAPP_BROKER_API_KEY`) e `BROKER_WEBHOOK_HMAC_SECRET` = `WHATSAPP_WEBHOOK_HMAC_SECRET`. O broker entrega os eventos em `http://api:4000/api/integrations/whatsapp/webhook` com a chave em `x-api-key` e a assinatura HMAC-SHA256 do corpo em `x-webhook-signature`; com `NODE_ENV=production` a API rejeita eventos sem assinatura, então defina `WHATSAPP_WEBHOOK_HMAC_SECRET` em produção. O transporte HTTP é o único modo suportado: a variável legada `WHATSAPP_MODE` foi removida e qualquer definição interrompe a API. Variáveis do broker: `apps/whatsapp-broker/README.md`; contrato API ↔ broker: `docs/whatsapp-broker-contracts.md`.

As variáveis `WHATSAPP_OUTBOUND_CIRCUIT_MAX_FAILURES`, `WHATSAPP_OUTBOUND_CIRCUIT_WINDOW_MS` e `WHATSAPP_OUTBOUND_CIRCUIT_COOLDOWN_MS` controlam o circuito de proteção de envios outbound, definindo quantas falhas consecutivas são toleradas, a janela considerada e o tempo de cooldown antes de liberar novos envios.

As variáveis `RATE_LIMIT_WINDOW_MS` e `RATE_LIMIT_MAX_REQUESTS` permitem ajustar a janela e o número máximo de requisições por IP aplicados pelo middleware de rate limiting da API. Valores não numéricos ou inválidos são ignorados e os padrões (15 minutos / 100 requisições) são utilizados. Use `CORS_ALLOWED_ORIGINS` para informar uma lista (separada por vírgula) de domínios extras autorizados a consumir a API via navegador; a API libera `FRONTEND_URL`, `CORS_ALLOWED_ORIGINS` e, fora de produção, `http://localhost:5173`/`:4173` (e os equivalentes em `127.0.0.1`).

## 4. Subindo os serviços

Na raiz do repositório:

```bash
# subir PostgreSQL + Redis + migrações + API + broker WhatsApp + Web
docker compose up --build

# produção (sem portas de banco/broker expostas, segredos obrigatórios)
docker compose -f docker-compose.prod.yml up -d --build
```

A primeira execução fará o build das imagens da API (alvos `runtime` e `migrate`), do broker e do frontend. Se o serviço `migrate` falhar, a API não sobe: veja `docker compose logs migrate`.

## 5. Verificações rápidas
- API: `curl http://localhost:4000/healthz`
- Broker WhatsApp: `curl http://localhost:4100/health`
- Web: acessar `http://localhost:5173`
- Postgres: `docker exec -it ticketz-postgres psql -U ticketz`
- Redis: `docker exec -it ticketz-redis redis-cli ping`

## 6. Parando os serviços

```bash
docker compose down

# para remover volumes (dados serão perdidos!)
docker compose down -v
```

## 7. Debug / logs

- `docker compose logs -f api`
- `docker compose logs -f whatsapp-broker`
- `docker compose logs -f web`
- `docker compose exec api sh` (para abrir shell dentro do container)

Mantenha o arquivo `.env` fora do controle de versão (listado em `.gitignore`) e lembre-se de girar senhas/tokens ao mover para produção.

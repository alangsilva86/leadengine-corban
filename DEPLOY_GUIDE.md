# 🚀 Guia de Deploy em Produção - Ticketz LeadEngine

Este guia fornece instruções passo a passo para realizar o deploy do Ticketz LeadEngine em um ambiente de produção.

## 📋 Pré-requisitos

- **Servidor Linux** (Ubuntu 20.04+ recomendado)
- **Docker** e **Docker Compose** instalados
- **Domínio** configurado (opcional, mas recomendado)
- **Certificado SSL** (Let's Encrypt recomendado)

## 🔧 Preparação do Servidor

### 1. Instalar Docker

```bash
# Atualizar sistema
sudo apt update && sudo apt upgrade -y

# Instalar Docker
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh

# Adicionar usuário ao grupo docker
sudo usermod -aG docker $USER

# Instalar Docker Compose
sudo curl -L "https://github.com/docker/compose/releases/latest/download/docker-compose-$(uname -s)-$(uname -m)" -o /usr/local/bin/docker-compose
sudo chmod +x /usr/local/bin/docker-compose
```

### 2. Clonar o Repositório

```bash
git clone https://github.com/alangsilva86/leadengine-corban.git
cd leadengine-corban
```

## ⚙️ Configuração

### 1. Configurar Variáveis de Ambiente

Crie um arquivo `.env` na raiz (fora do git: já está no `.gitignore` e no `.dockerignore`). O `docker-compose.prod.yml` lê dele as variáveis; os nomes e o significado de cada uma estão em `apps/api/.env.example`, `apps/whatsapp-broker/.env.example` e `docs/docker.md`.

```bash
nano .env
```

O Compose de produção **não sobe** sem `JWT_SECRET`, `POLL_METADATA_ENCRYPTION_KEY`, `ONBOARDING_INVITE_EMAIL_FROM`, `ONBOARDING_PORTAL_BASE_URL`, `WHATSAPP_BROKER_API_KEY` e `WHATSAPP_WEBHOOK_HMAC_SECRET` (interpolação `${VAR:?}`). Gere os segredos com `openssl rand -hex 32`.

**⚠️ IMPORTANTE**: Altere os seguintes valores obrigatoriamente:

- `DATABASE_URL`: string completa de conexão PostgreSQL usada pela API (Compose já exporta, mas pipelines de PaaS exigem o valor explícito).
- `POSTGRES_PASSWORD`: Use uma senha forte para o banco interno (caso utilize Compose).
- `JWT_SECRET`: Gere com `openssl rand -base64 64` — sem ele a emissão de tokens falhará.
- `FRONTEND_URL`: Seu domínio real.
- `CORS_ALLOWED_ORIGINS`: Caso tenha múltiplos domínios/frontends que consomem a API, liste-os separados por vírgula.
- `VITE_API_URL`: URL da API (ex: https://api.seudominio.com) consumida pelo frontend.
- `VITE_AUTH_PROVIDER`, `VITE_DEFAULT_TENANT_HINT`, `VITE_AUTH_PREFILL_EMAIL`, `VITE_AUTH_PREFILL_PASSWORD`: controlam o formulário de login e o link "Iniciar onboarding guiado" quando o provider é `invite`.
- `ONBOARDING_INVITE_EMAIL_FROM`, `ONBOARDING_INVITE_SMS_SENDER` e `ONBOARDING_PORTAL_BASE_URL`: habilitam o envio de convites e o link público `/onboarding`.
- `WHATSAPP_BROKER_API_KEY` e `WHATSAPP_WEBHOOK_HMAC_SECRET`: chave da API ↔ broker e segredo HMAC dos webhooks. Com `NODE_ENV=production` a API rejeita (401 `INVALID_SIGNATURE`) todo webhook sem assinatura válida, então o segredo é obrigatório. `WHATSAPP_WEBHOOK_API_KEY` é opcional (vazio = usa `WHATSAPP_BROKER_API_KEY`).
- Remova qualquer variável `WHATSAPP_MODE` legada; o transporte HTTP é o único modo disponível e a aplicação aborta o boot se detectar a variável.

### 1.1. Broker WhatsApp e persistência das sessões

O antigo sidecar Baileys dentro da API foi removido (qualquer `WHATSAPP_MODE=sidecar` interrompe o boot). O WhatsApp agora passa pelo broker próprio em `apps/whatsapp-broker` (Baileys, pareamento por QR code), que roda como **serviço separado**:

- As credenciais de cada número ficam em `BROKER_DATA_DIR` (`/data` na imagem). Esse diretório **precisa de volume persistente**: sem ele, todo restart ou redeploy do broker desconecta os números e exige ler o QR de novo. Apagar o volume equivale a deslogar todos os números.
- Rode **uma única réplica** do broker: duas instâncias com as mesmas credenciais derrubam uma à outra (`440`, conexão substituída).
- As chaves precisam ser iguais nos dois lados: `BROKER_API_KEY` = `WHATSAPP_BROKER_API_KEY`, `BROKER_WEBHOOK_API_KEY` = `WHATSAPP_WEBHOOK_API_KEY` (vazio nos dois = chave do broker) e `BROKER_WEBHOOK_HMAC_SECRET` = `WHATSAPP_WEBHOOK_HMAC_SECRET`. Detalhes em `apps/whatsapp-broker/README.md`.

### 2. Configurar Domínio (Opcional)

Se você tem um domínio, configure os DNS:

```
A    @           IP_DO_SERVIDOR
A    api         IP_DO_SERVIDOR
A    www         IP_DO_SERVIDOR
```

## 🚀 Deploy

### ✅ Validação antes do deploy

Rode na raiz, com as mesmas versões do CI (Node do `.nvmrc`, pnpm 9.12.3 do `packageManager`):

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run build              # prisma:generate → libs → API → web → broker
pnpm run typecheck:ratchet  # nenhum arquivo pode ganhar erros de TypeScript
pnpm test                   # API (sem banco), web e broker
```

O job `build`/`test` de `.github/workflows/ci.yml` executa os mesmos passos; não faça deploy de um commit com CI vermelho.

### 1. Deploy com Docker Compose

```bash
# Build das imagens (API, migrate, broker e web)
docker compose -f docker-compose.prod.yml build

# Sobe tudo na ordem certa: postgres/redis saudáveis → migrate (prisma migrate deploy) → API → web
docker compose -f docker-compose.prod.yml up -d

# Conferir que a migração terminou com código 0
docker compose -f docker-compose.prod.yml ps -a migrate
docker compose -f docker-compose.prod.yml logs migrate
```

O serviço `migrate` (alvo `migrate` do `apps/api/Dockerfile`) roda `pnpm run db:migrate:deploy` e termina; a API só inicia quando ele sai com sucesso (`service_completed_successfully`). Se a migração falhar, o `up` termina com erro e a API nova não é iniciada; corrija e rode de novo. Para aplicar só as migrações: `docker compose -f docker-compose.prod.yml run --rm migrate`.

Postgres e Redis ficam publicados apenas em `127.0.0.1` do host, e o broker não publica porta (só a API o acessa pela rede interna).

#### Imagens Docker

As imagens são construídas a partir da **raiz** do monorepo (o `.dockerignore` da raiz mantém `node_modules`, `dist`, `.env*`, o estado local do broker (`apps/whatsapp-broker/data`) e cópias `* 2` do iCloud fora do contexto):

| Imagem | Comando | Runtime |
| --- | --- | --- |
| API | `docker build -f apps/api/Dockerfile -t ticketz-api .` | `node:22.22.2-bookworm-slim`, usuário `node`, `node dist/server.mjs` na porta `4000`, healthcheck em `/ready` |
| Migrações | `docker build -f apps/api/Dockerfile --target migrate -t ticketz-api-migrate .` | workspace completo; executa `pnpm run db:migrate:deploy` |
| Web | `docker build -f apps/web/Dockerfile -t ticketz-web --build-arg VITE_API_URL=... .` | `nginx-unprivileged` (uid 101) na porta **8080**, `/health` |
| Broker WhatsApp | `docker build -f apps/whatsapp-broker/Dockerfile -t leadengine-whatsapp-broker .` | `node:22.22.2-bookworm-slim`, usuário `node`, `node dist/index.mjs` na porta `4100`, `/health`, estado em `/data` (volume) |

- pnpm 9.12.3 vem do `packageManager` via Corepack e a instalação usa `pnpm install --frozen-lockfile`.
- A imagem da API contém só as dependências de produção (`pnpm deploy --prod`), o cliente Prisma gerado e o bundle. Diretórios graváveis: `/app/logs`, `/app/uploads` e `/app/data` (`POLL_METADATA_STORE_PATH=/app/data/poll-metadata.json`). Com bind mounts em Linux, dê permissão de escrita ao uid `1000`.
- As variáveis `VITE_*` do frontend são **build args** (entram no bundle); defini-las no runtime não tem efeito. Sem `VITE_API_URL` o app usa a mesma origem e o nginx encaminha `/api/` e `/socket.io/` para `API_UPSTREAM` (padrão `http://api:4000`, resolvido via DNS do Docker em `NGINX_RESOLVER=127.0.0.11`).
- A porta do container web passou de 80 para 8080 (nginx sem root); os arquivos Compose já publicam `5173:8080` (dev) e `${WEB_PORT:-80}:8080` (prod).
- **Broker WhatsApp**: os dois arquivos Compose sobem o serviço `whatsapp-broker` (`apps/whatsapp-broker/Dockerfile`, contexto na raiz, porta `4100`, healthcheck em `/health`) com as sessões no volume `whatsapp_broker_data` (`/data`). Em produção ele não publica porta: só a API o acessa pela rede interna (`WHATSAPP_BROKER_URL=http://whatsapp-broker:4100`). Defina `WHATSAPP_BROKER_API_KEY`, `WHATSAPP_WEBHOOK_HMAC_SECRET` e, se quiser uma chave separada para os webhooks, `WHATSAPP_WEBHOOK_API_KEY`; o Compose repassa os mesmos valores ao broker (`BROKER_*`). Detalhes em `apps/whatsapp-broker/README.md`.

### 2. Railway (API via nixpacks)

O serviço da API no Railway é construído pelo `nixpacks.toml` da raiz:

| Fase | Comandos |
| --- | --- |
| setup | `nodejs_22` + `openssl` do nixpkgs `01fbdeef22b76df85ea168fbfe1bfd9e63681b30` (Node 22.22.2) |
| install | `npm install -g corepack@0.24.1 && corepack enable` → `pnpm install --prod=false --frozen-lockfile --prefer-offline` |
| build | `pnpm --filter @ticketz/storage run prisma:generate` → `pnpm --filter @ticketz/api run build` |
| start | `pnpm --filter @ticketz/api run start` (`node dist/server.mjs`) |

Por que o arquivo mudou (nov/2026):

- O `package.json` raiz exige `node >=22.12 <23` e `pnpm 9.12.3` com `engine-strict=true`. A configuração anterior (`nixPkgs = ['nodejs-20_x', 'pnpm']`) entregava, no nixpacks 1.41, Node **20.18.1** e o pnpm do nixpkgs (**9.15.x**); as duas versões faziam o `pnpm install` abortar com `ERR_PNPM_UNSUPPORTED_ENGINE`. O pnpm exato vem do Corepack, como o provider Node do nixpacks já faz por padrão quando existe `packageManager`.
- **Node 22 (nov/2026)**: o Node 20 saiu de suporte (EOL em abr/2026) e o AWS SDK v3 exige Node 22 a partir de jan/2027. O archive `01fbdeef22b76df85ea168fbfe1bfd9e63681b30` (nixpkgs-unstable, 23/abr/2026) tem `nodejs_22 = 22.22.2`, a mesma versão do `.nvmrc` e das imagens Docker. Como foi verificado: o `pkgs/development/web/nodejs/v22.nix` desse commit declara `version = "22.22.2"` com `sha256 = b6bedd3a…3132`, igual ao `node-v22.22.2.tar.xz` do `SHASUMS256.txt` oficial do nodejs.org; o commit é ancestral de `nixpkgs-unstable`; e as saídas `x86_64-linux` (`/nix/store/6x6v11xjf0psckgqmyhfyhw9bdma0rn6-nodejs-22.22.2`) e `aarch64-linux` estão no `cache.nixos.org` (narinfo 200), então o Railway baixa o binário em vez de compilar. O archive padrão do nixpacks 1.41 para Node 22 (`e6f23dc0…`) traz 22.14.0.
- Para atualizar o patch do Node: mude `.nvmrc`, `.node-version`, `ARG NODE_VERSION` dos três Dockerfiles (`apps/api`, `apps/web`, `apps/whatsapp-broker`) e escolha um commit do nixpkgs com a mesma versão (ex.: `curl "https://search.devbox.sh/v1/resolve?name=nodejs&version=<versão>"` devolve um commit com binário em cache; confira o `v22.nix` do commit).
- `openssl` voltou à lista: o provider o adiciona automaticamente para projetos com Prisma, mas uma lista `nixPkgs` própria o remove.
- Saíram os `echo`/`grep` de depuração e o `cat CACHE_BUSTER`; o `ls` do bundle virou desnecessário (o build falha se o `tsup` falhar).
- **Não** é preciso rodar `build:libs` antes do build da API: o `tsup` empacota `@ticketz/{core,shared,storage,contracts,wa-contracts}` a partir do código-fonte (pelos `paths` do `apps/api/tsconfig.json`) e `@leadengine/wa-status` é compilado no `postinstall`. Validado com um clone limpo: build com os comandos acima, `node apps/api/dist/server.mjs` respondendo `/ready` 200 e login (consulta ao Postgres via Prisma) 200.
- Migrações continuam fora do build: rode `pnpm run db:migrate:deploy` (pre-deploy command ou job manual) antes de promover a release.

### 3. Railway: broker WhatsApp (Dockerfile + volume)

O broker é um serviço próprio no mesmo projeto do Railway, construído pelo `apps/whatsapp-broker/Dockerfile` (o `nixpacks.toml` da raiz é só da API):

1. **Novo serviço** a partir do mesmo repositório/branch. *Root Directory* = raiz do repositório (o Dockerfile copia o lockfile e o workspace da raiz) e variável `RAILWAY_DOCKERFILE_PATH=apps/whatsapp-broker/Dockerfile`.
2. **Volume** montado em `/data` no serviço do broker, **antes** do primeiro QR. Sem volume, cada deploy/restart desconecta os números.
3. **Variáveis do broker**:
   - `BROKER_API_KEY` (igual a `WHATSAPP_BROKER_API_KEY` da API) e `BROKER_WEBHOOK_HMAC_SECRET` (igual a `WHATSAPP_WEBHOOK_HMAC_SECRET`); `BROKER_WEBHOOK_API_KEY` só se a API usar `WHATSAPP_WEBHOOK_API_KEY` diferente. Prefira *reference variables* (`${{api.WHATSAPP_BROKER_API_KEY}}`) para não duplicar segredos.
   - `BROKER_DATA_DIR=/data` (já é o padrão da imagem), `PORT=4100`, `HOST=::` (a rede privada do Railway usa IPv6; `::` aceita IPv4 e IPv6).
   - `RAILWAY_RUN_UID=0`: o Railway monta volumes como `root` e a imagem roda como `node`; sem isso o broker não consegue gravar em `/data`.
   - `NODE_ENV=production`.
4. **Rede**: não gere domínio público para o broker. A API o acessa pela rede privada: `WHATSAPP_BROKER_URL=http://<serviço-do-broker>.railway.internal:4100`.
5. **Healthcheck**: *Healthcheck Path* = `/health` (o Railway ignora o `HEALTHCHECK` do Dockerfile). **Réplicas = 1** (serviço com volume não escala e duas sessões com as mesmas credenciais se derrubam).
6. **Variáveis da API**: `WHATSAPP_BROKER_URL` (acima), `WHATSAPP_BROKER_API_KEY`, `WHATSAPP_WEBHOOK_HMAC_SECRET`, `WHATSAPP_WEBHOOK_API_KEY` (opcional) e `WHATSAPP_BROKER_WEBHOOK_URL` = URL que o broker usa para entregar eventos na API — a interna (`http://<serviço-da-api>.railway.internal:<PORT da API>/api/integrations/whatsapp/webhook`, com a API escutando em `::`) ou a pública (`https://<domínio-da-api>/api/integrations/whatsapp/webhook`). A API envia essa URL ao broker na criação de cada instância.

> Cache mounts e `VOLUME` no Dockerfile: o builder do Railway exige que o `id` de cada `RUN --mount=type=cache` comece com `s/<service id>-` e não aceita a instrução `VOLUME` (o volume é configurado no painel). Confira o build do broker no primeiro deploy; se falhar por isso, ajuste o Dockerfile antes de seguir.

### 4. Ordem de deploy de uma release (Railway)

1. **CI verde** no commit (build, ratchet de tipos e testes de API, web e broker).
2. **Backup do banco** (snapshot do Postgres no Railway ou `pg_dump`).
3. **Migração** com as URLs de produção: `pnpm run db:migrate:deploy` (exige `DATABASE_URL` e `DATABASE_DIRECT_URL`), ou como *Pre-deploy Command* do serviço da API. As migrações desta base são aditivas (ex.: `20270301000100_outreach_guardrails` só cria tipos, tabelas e duas colunas com default em `contacts`), então a versão anterior da API continua funcionando com o schema novo — aplicar antes do código é seguro.
4. **Broker**: deploy e `/health` verde (primeira vez: passos da seção 3).
5. **API**: atualizar as variáveis `WHATSAPP_*` e fazer o deploy; conferir `/ready` e `/healthz` (bloco `whatsapp.runtime`).
6. **Web**: deploy (variáveis `VITE_*` exigem novo build).
7. **Validação**: conectar um número por QR em **/channels**, mandar e receber uma mensagem e fazer *redeploy* do broker: a instância deve voltar `connected` **sem** pedir QR (prova de que o volume está montado).

### 5. Rollback

- **API / web**: *Redeploy* do deployment anterior no Railway (ou `git revert` + deploy). Não é preciso desfazer a migração: o schema novo é compatível com o código anterior.
- **Broker**: *Redeploy* do deployment anterior; o volume é mantido e os números continuam pareados. **Nunca** apague o volume para "resetar" (desconecta todos os números). Para desligar o WhatsApp na API sem mexer no broker, remova `WHATSAPP_BROKER_URL`/`WHATSAPP_BROKER_API_KEY`: as rotas passam a responder `503 WHATSAPP_NOT_CONFIGURED`.
- **Banco** (último recurso, depois do rollback do código): o `migration.sql` de cada migração traz o SQL de reversão comentado no final; execute-o manualmente e apague a linha correspondente em `_prisma_migrations`. Os dados gravados nas tabelas novas são perdidos.

### 👤 Provisionar operadores via onboarding

1. Gere um token e registre em `onboarding_invites` (pode usar Prisma Studio, `psql` ou um script de seed). Campos mínimos: `token`, `email`, `channel` (`email`/`sms`), `organization` e, opcionalmente, `tenantSlugHint`.
2. Configure `ONBOARDING_INVITE_EMAIL_FROM`, `ONBOARDING_INVITE_SMS_SENDER` e `ONBOARDING_PORTAL_BASE_URL` apontando para a URL pública do frontend (`https://app.seudominio.com/onboarding`).
3. Envie para o cliente o link `${ONBOARDING_PORTAL_BASE_URL}?token=<TOKEN>`; o operador valida o convite, cadastra nome/slug e senha e a API executa `/api/onboarding/setup`, criando tenant, fila, campanha e primeiro administrador.
4. Após a conclusão, o operador recebe o JWT na resposta e já pode continuar o fluxo conectando o WhatsApp diretamente no portal.

## 🔍 Verificação

### 1. Verificar Status dos Serviços

```bash
# Ver status dos containers
docker compose -f docker-compose.prod.yml ps

# Ver logs
docker compose -f docker-compose.prod.yml logs -f
```

### 2. Testar Endpoints

```bash
# Testar API
curl http://localhost:4000/healthz

# Testar Frontend
curl http://localhost/health

# Testar o broker WhatsApp (sem porta publicada: pela rede interna)
docker compose -f docker-compose.prod.yml exec whatsapp-broker \
  node -e "fetch('http://127.0.0.1:4100/health').then(r=>r.text()).then(console.log)"
```

### 3. Validar Integração WhatsApp

Após configurar o broker (variáveis `WHATSAPP_BROKER_*` e webhook) e finalizar o deploy, valide os fluxos principais:

```bash
curl -H "x-tenant-id: <TENANT_ID>" http://localhost:4000/api/integrations/whatsapp/instances
curl -H "x-tenant-id: <TENANT_ID>" http://localhost:4000/api/integrations/whatsapp/instances/<INSTANCE_ID>/qr
curl -H "x-tenant-id: <TENANT_ID>" http://localhost:4000/api/integrations/whatsapp/instances/<INSTANCE_ID>/status
```

Os retornos devem refletir os dados reais do broker, sem recorrer ao QR de fallback, confirmando que a criação e conexão das instâncias estão operando end-to-end.

Para validar o pipeline completo (webhook → Socket.IO → persistência) execute o smoke test automatizado:

```bash
API_URL="http://localhost:4000" \
WHATSAPP_WEBHOOK_API_KEY="<API_KEY>" \
WHATSAPP_WEBHOOK_HMAC_SECRET="<SEGREDO_HMAC>" \
WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE=true \
ACCESS_TOKEN="<JWT_DO_OPERADOR>" \
TENANT_ID="demo-tenant" \
INSTANCE_ID="alan" \
pnpm test:whatsapp
```

Contra uma API em produção a assinatura é obrigatória: sem `WHATSAPP_WEBHOOK_HMAC_SECRET` + `WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE=true` o script envia o webhook sem assinatura e recebe 401.

O script `scripts/whatsapp-smoke-test.ts` envia um evento inbound sintético, aguarda `messages.new` e confirma a mensagem via REST. Caso necessário, utilize `pnpm exec tsx scripts/replay-baileys-log.ts` para reproduzir logs reais do broker WhatsApp diretamente no webhook HTTP.

## 🔒 SSL/HTTPS (Recomendado)

### 1. Instalar Certbot

```bash
sudo apt install certbot python3-certbot-nginx -y
```

### 2. Configurar Nginx Proxy

Crie um arquivo `/etc/nginx/sites-available/ticketz`:

```nginx
server {
    listen 80;
    server_name seudominio.com www.seudominio.com;

    location / {
        proxy_pass http://localhost;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /api/ {
        proxy_pass http://localhost:4000/api/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name api.seudominio.com;

    location / {
        proxy_pass http://localhost:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### 3. Ativar Site e Obter SSL

```bash
# Ativar site
sudo ln -s /etc/nginx/sites-available/ticketz /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx

# Obter certificado SSL
sudo certbot --nginx -d seudominio.com -d www.seudominio.com -d api.seudominio.com
```

## 📊 Monitoramento

### 1. Logs

```bash
# Ver logs em tempo real
docker compose -f docker-compose.prod.yml logs -f

# Ver logs específicos
docker compose -f docker-compose.prod.yml logs api
docker compose -f docker-compose.prod.yml logs whatsapp-broker
docker compose -f docker-compose.prod.yml logs web
docker compose -f docker-compose.prod.yml logs postgres
```

### 2. Métricas

```bash
# Ver uso de recursos
docker stats

# Ver espaço em disco
df -h

# Ver uso de memória
free -h
```

## 🔄 Atualizações

### 1. Atualizar Código

```bash
# Fazer backup (seção abaixo) e puxar atualizações
git pull origin main

# Rebuild e redeploy: o serviço `migrate` aplica as migrações novas antes de a API reiniciar
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml up -d
```

### 2. Backup Manual

```bash
# Backup do banco
docker compose -f docker-compose.prod.yml exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > backup_$(date +%Y%m%d_%H%M%S).sql

# Backup dos uploads
tar -czf uploads_backup_$(date +%Y%m%d_%H%M%S).tar.gz uploads/

# Backup das sessões do broker WhatsApp (volume whatsapp_broker_data). Contém credenciais: guarde cifrado.
docker run --rm -v "$(basename "$PWD")_whatsapp_broker_data:/data:ro" -v "$PWD:/backup" alpine \
  tar -czf /backup/whatsapp_broker_data_$(date +%Y%m%d_%H%M%S).tar.gz -C /data .
```

## 🆘 Troubleshooting

### 1. Problemas Comuns

**Container não inicia:**
```bash
# Ver logs detalhados
docker compose -f docker-compose.prod.yml logs [service_name]

# Verificar configuração
docker compose -f docker-compose.prod.yml config
```

**Banco de dados não conecta:**
```bash
# Verificar se o banco está rodando
docker compose -f docker-compose.prod.yml ps postgres

# Testar conexão
docker compose -f docker-compose.prod.yml exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT 1;"'
```

**API não responde:**
```bash
# Verificar logs da API
docker compose -f docker-compose.prod.yml logs api

# Verificar se a porta está aberta
netstat -tlnp | grep :4000
```

### 2. Reiniciar Serviços

```bash
# Reiniciar tudo
docker compose -f docker-compose.prod.yml restart

# Reiniciar serviço específico
docker compose -f docker-compose.prod.yml restart api
```

## 📞 Suporte

Para suporte técnico ou dúvidas sobre o deploy:

1. Verifique os logs primeiro
2. Consulte a documentação no README.md
3. Abra uma issue no repositório GitHub

---

**✅ Após seguir este guia, seu Ticketz LeadEngine estará rodando em produção!**

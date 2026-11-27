# syntax=docker/dockerfile:1
# ============================================================================
# Broker WhatsApp (Baileys, pareamento por QR) — build a partir da raiz do monorepo:
#   docker build -f apps/whatsapp-broker/Dockerfile -t leadengine-whatsapp-broker .
# O ÚLTIMO estágio é o runtime (o docker compose builda sem `target`).
# Estado (registro de instâncias + credenciais do WhatsApp) fica em /data: monte um volume ali (Compose ou painel
# do Railway), senão todo restart do container exige ler o QR de novo. Sem instrução VOLUME (o builder do Railway
# a rejeita) e sem cache mounts do BuildKit (o Railway exige ids próprios `s/<service-id>-…`): builda igual em
# qualquer lugar.
# ============================================================================

ARG NODE_VERSION=22.22.2

# ----------------------------------------------------------------------------
# build: só as dependências do broker, bundle com tsup e pacote de produção em /out
# ----------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
ENV PNPM_HOME=/pnpm \
    COREPACK_HOME=/usr/local/share/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /app

# Só o lockfile define o que é baixado: esta camada fica em cache até ele mudar.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
RUN pnpm fetch --frozen-lockfile
COPY . .
# --ignore-scripts: os hooks da raiz (only-allow, build do wa-status) não se aplicam ao broker, e as
# dependências dele não precisam de scripts (sharp/whatsapp-rust-bridge usam binários/WASM prontos).
RUN pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --filter @leadengine/whatsapp-broker...
RUN pnpm --filter @leadengine/whatsapp-broker run build
RUN pnpm --filter @leadengine/whatsapp-broker deploy --prod --prefer-offline --ignore-scripts /out \
    && rm -rf /out/dist && cp -R apps/whatsapp-broker/dist /out/dist \
    && rm -rf /out/src /out/test /out/data /out/.env* /out/*.config.ts /out/tsconfig*.json /out/Dockerfile \
    && rm -f /out/dist/*.map

# ----------------------------------------------------------------------------
# runtime: Node 22 + dependências de produção + bundle. Começa como root só no entrypoint, que acerta o dono de
# /data (volume do Railway vem como root) e troca para o usuário `node` antes de iniciar o broker.
# ----------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates dumb-init \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PORT=4100 \
    HOST=0.0.0.0 \
    BROKER_DATA_DIR=/data
WORKDIR /app
COPY --from=build --chown=node:node /out ./
COPY --chmod=755 apps/whatsapp-broker/docker-entrypoint.sh /usr/local/bin/broker-entrypoint
# Volume novo do Docker herda dono e permissões do diretório da imagem.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4100)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["dumb-init", "--", "broker-entrypoint"]
CMD ["node", "dist/index.mjs"]

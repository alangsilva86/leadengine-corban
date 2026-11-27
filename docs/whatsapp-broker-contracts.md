# Contrato API ↔ broker WhatsApp

O broker WhatsApp é o pacote interno `apps/whatsapp-broker` (`@leadengine/whatsapp-broker`): Baileys com pareamento por QR code, porta `4100`, sessões em disco (`BROKER_DATA_DIR`, volume `/data` no Docker). A API e o broker só conversam por HTTP:

- **API → broker**: chamadas REST com `X-API-Key`, configuradas por `WHATSAPP_BROKER_URL` + `WHATSAPP_BROKER_API_KEY`.
- **broker → API**: eventos no webhook `POST /api/integrations/whatsapp/webhook`.

Como rodar o broker e suas variáveis `BROKER_*`: [`apps/whatsapp-broker/README.md`](../apps/whatsapp-broker/README.md). O código da API é a fonte da verdade; este documento resume o que ele espera, com os arquivos de referência.

## Configuração na API

- `apps/api/src/config/whatsapp-config.ts` lê as variáveis. O WhatsApp só fica habilitado com `WHATSAPP_BROKER_URL` e `WHATSAPP_BROKER_API_KEY`; sem elas as rotas de `apps/api/src/routes/integrations/` respondem `503 WHATSAPP_NOT_CONFIGURED`.
- `WHATSAPP_BROKER_WEBHOOK_URL` (padrão `http://localhost:4000/api/integrations/whatsapp/webhook`; no Compose, `http://api:4000/...`) é enviada ao broker na criação de cada instância.
- O webhook é validado com `WHATSAPP_WEBHOOK_API_KEY` (padrão: `WHATSAPP_BROKER_API_KEY`) e `WHATSAPP_WEBHOOK_HMAC_SECRET`. No broker os valores equivalentes são `BROKER_API_KEY`, `BROKER_WEBHOOK_API_KEY` e `BROKER_WEBHOOK_HMAC_SECRET` e precisam ser iguais. Com `NODE_ENV=production` (padrão da imagem Docker do broker) o broker não sobe sem `BROKER_WEBHOOK_HMAC_SECRET`, porque a API rejeitaria todos os webhooks (401).
- O transporte é sempre HTTP: `WHATSAPP_MODE` foi removida e a API aborta o boot se ela existir (`apps/api/src/config/whatsapp.ts`). `/healthz` expõe o estado do transporte (`apps/api/src/health.ts`).

## API → broker

Cabeçalhos: `X-API-Key` (chave crua, sem `Bearer`), `Accept: application/json`, `X-Tenant-Id` + `?tenantId=` na listagem e na criação, `Idempotency-Key` nos envios. Timeout padrão de 15 s (`WHATSAPP_BROKER_TIMEOUT_MS`). Respostas 2xx devem ser JSON ou vazias (204); erros no formato `{ "error": { "code", "message" } }`.

| Rota no broker | Uso | Referência na API |
| --- | --- | --- |
| `GET /health` | checagem antes de listar instâncias | `services/whatsapp-broker-client.ts` (`checkHealth`) |
| `GET /instances?tenantId=` | lista e status das instâncias do tenant | `listInstances` |
| `POST /instances?tenantId=` com `{ name, id, instanceId, webhookUrl, verifyToken }` | cria a instância | `createInstance` |
| `GET /instances/:id/qr.png`, `GET /instances/:id/status` | QR code e status | `getQrCode`, `getStatus` |
| `POST /instances/:id/logout`, `POST /instances/:id/session/wipe` | desconecta / apaga a sessão | `disconnectInstance` |
| `DELETE /instances/:id` | remove a instância | `deleteInstance` |
| `POST /instances/:id/send-text` | envios `text`, `template`, `location`, `contact` | `features/whatsapp-transport/http-transport.ts` (`sendViaDirectRoutes`) |
| `POST /instances/:id/send-media` | envios `image`, `video`, `document`, `audio` | idem |
| `POST /instances/:id/media/download` | download de mídia inbound quando o CDN do WhatsApp falha (`directPath` do CDN ou URL `https://*.whatsapp.net`; outro destino → `400 INVALID_MEDIA_REQUEST`; `413 MEDIA_TOO_LARGE` acima de 100 MB; `504 MEDIA_DOWNLOAD_TIMEOUT` após 60 s; `502 MEDIA_DOWNLOAD_FAILED`) | `features/whatsapp-inbound/services/media-downloader.ts` |

Corpo dos envios: `{ sessionId, instanceId, to, type, previewUrl?, externalId?, metadata?, template?, location?, contact?, contacts? }` mais `text`/`message` (texto) ou `caption`/`message` e o objeto aninhado `media: { url, mimetype?, fileName? }` (mídia). Não existe `mediaUrl` plano no corpo enviado ao broker.

**Mídia por URL (lado da API, proteção contra SSRF).** O broker baixa `media.url` de dentro da rede interna, então a API
valida a URL antes de despachar (`apps/api/src/services/whatsapp-media-url-policy.ts`, chamada em `sendToContact`,
`sendOnTicket`, `sendAdHoc` e no ponto único de despacho `send-message.ts`, antes de gravar a mensagem ou criar o
ticket). Só passa URL `https:` (`http:` apenas com `NODE_ENV` diferente de `production`), sem usuário/senha, cujo host
está na allowlist — o host de `S3_ENDPOINT` (storage próprio: as URLs assinadas devolvidas por
`POST /api/whatsapp/uploads`, que é o fluxo de anexos do Composer) mais `WHATSAPP_MEDIA_ALLOWED_HOSTS` (vírgulas; aceita
`host`, `host:porta`, URL completa ou `*.dominio` para subdomínios) — e que não é IP literal privado, loopback,
link-local ou reservado (nem `localhost`; IPv4 em decimal/hex e IPv6 mapeado também contam). Fora de produção um IP
privado só passa se ele mesmo estiver na allowlist (MinIO/Supabase local). Recusa: `400`
`{ error: { code: "MEDIA_URL_NOT_ALLOWED", message, details: { reason } } }`, com `reason` =
`INVALID_URL` | `PROTOCOL_NOT_ALLOWED` | `CREDENTIALS_NOT_ALLOWED` | `PRIVATE_ADDRESS` | `HOST_NOT_ALLOWED`; nada é gravado
nem enviado. A API não resolve DNS: um nome permitido que resolva para IP interno é barrado pelo broker, que valida de
novo do lado dele (defesa em profundidade).

Recusas de mídia vindas do broker (lado da API): `400 MEDIA_URL_NOT_ALLOWED`, `413 MEDIA_TOO_LARGE` e
`424 MEDIA_FETCH_FAILED` são lidas com o `reason` do corpo (`handleWhatsAppBrokerError` guarda em
`WhatsAppBrokerError.details.reason`), não passam pela tradução 400 → `INVALID_TO` (que num primeiro contato gravaria o
número na supressão `INVALID_NUMBER`) nem por `BROKER_TIMEOUT`, deixam a mensagem `FAILED` sem nova tentativa, não contam
para o circuit breaker da instância e chegam ao cliente com o mesmo status e código:
`{ error: { code, message, details: { reason, source: "broker", brokerRequestId } } }`. `502 SEND_OUTCOME_UNKNOWN` cai na
regra geral de 5xx do envio: resultado incerto, mensagem `PENDING` para conciliação, sem marcar falha nem reenviar, e o
envio conta para orçamento/frequência.

Erros de envio do broker: `409 SESSION_NOT_CONNECTED`, `422 INVALID_TO`, `400 INVALID_PAYLOAD`, `502 RECIPIENT_LOOKUP_FAILED`, `502 SEND_FAILED` (o Baileys recusou/lançou erro no `sendMessage`; antes virava `500 INTERNAL_ERROR`) e `502 SEND_OUTCOME_UNKNOWN` (abaixo). Só no `send-media`, todos antes de qualquer envio: `400 MEDIA_URL_NOT_ALLOWED`, `413 MEDIA_TOO_LARGE` (> 100 MB) e `424 MEDIA_FETCH_FAILED`. O broker não barra envios por restrição da conta: só expõe os sinais abaixo; quem decide é a API.

**`Idempotency-Key` persistente (lado do broker).** A chave (por instância, 24 h) fica num journal append-only em `BROKER_DATA_DIR/idempotency.jsonl` e sobrevive a restart, OOM e SIGKILL: repetição de um envio concluído devolve a mesma resposta (`Idempotent-Replayed: true`) sem reenviar. O registro "em andamento" é gravado imediatamente antes do `sendMessage` (validação, consulta do número e download da mídia não gravam nada — se falharem, a API pode repetir com a mesma chave). Uma chave que o boot encontra "em andamento" (o processo morreu no meio do envio, que pode ou não ter saído) **nunca é reenviada**: todo retry com ela recebe `502 SEND_OUTCOME_UNKNOWN` até expirar (24 h). É 5xx de propósito — a API trata 5xx de envio como resultado incerto (mensagem `PENDING`, sem falha nem reenvio). `SEND_FAILED` continua liberando a chave. Detalhes (formato, compactação, arquivo corrompido, custo de I/O) no README do broker.

**Mídia por URL (lado do broker, proteção contra SSRF).** O broker baixa `media.url` ele mesmo e entrega o arquivo ao Baileys (que nunca recebe a URL): `https:` (`http:` só com `NODE_ENV` diferente de `production`), sem usuário/senha, host em `BROKER_MEDIA_ALLOWED_HOSTS` quando definida (mesmo formato de `WHATSAPP_MEDIA_ALLOWED_HOSTS`), e **todos** os endereços resolvidos pelo DNS precisam ser públicos (privado, loopback, link-local/`169.254.169.254`, CGNAT, ULA `fc00::/7`/`fd00:ec2::254`, multicast, reservados e IPv4 embutido em IPv6 são recusados). A conexão usa os endereços validados (sem nova consulta: imune a DNS rebinding); redirecionamentos (até 3) são validados salto a salto; limite de 100 MB e 60 s. Fora de produção, um host listado sem curinga pode ser interno (MinIO/Supabase local), como na API. Recusa: `400 { error: { code: "MEDIA_URL_NOT_ALLOWED", message, reason, details: { reason }, requestId } }` com `reason` = `PROTOCOL_NOT_ALLOWED` | `CREDENTIALS_NOT_ALLOWED` | `HOST_NOT_ALLOWED` | `PRIVATE_ADDRESS` (os mesmos valores da API). Falha ao baixar uma URL permitida: `424 MEDIA_FETCH_FAILED` com `reason` = `DNS_LOOKUP_FAILED` | `NETWORK_ERROR` | `HTTP_STATUS` | `TOO_MANY_REDIRECTS` | `EMPTY_BODY` | `TIMEOUT` (4xx: nada foi enviado).

### Instância (resposta de `GET /instances`, `/status`, `/qr.png`, create)

Objeto **plano** — `findSessionPayloads` (`services/whatsapp-broker-client.ts`) trata qualquer objeto aninhado com `id`/`status`/`metadata` como outra instância, então nenhum campo é objeto. Além de `id`, `instanceId`, `name`, `tenantId`, `status`, `connected`, `phoneNumber`, `jid`, `qr`, `qrExpiresAt`, `createdAt`, `lastActivity`, `lastDisconnect` e `lastError`, o broker expõe os sinais da conta:

| Campo | Tipo | Significado |
| --- | --- | --- |
| `restrictionActive` | boolean | Restrição de novos contatos do WhatsApp ("reachout timelock"; o 463 nos acks é o sintoma). |
| `restrictionEndsAt` | ISO \| null | Fim da restrição. Sem expiração informada pelo servidor: agora + 60 s (como o WhatsApp Web); a API soma a margem dela. |
| `restrictionType` | string \| null | `enforcementType` do WhatsApp (`DEFAULT`, `BIZ_QUALITY`, `BIZ_COMMERCE_VIOLATION_*`…). |
| `newChatCapStatus` | `NONE` \| `FIRST_WARNING` \| `SECOND_WARNING` \| `CAPPED` \| null | Cota de conversas novas (`null` = nunca informada). |
| `newChatQuotaTotal`, `newChatQuotaUsed` | number \| null | Cota e uso no ciclo. |
| `newChatCycleEndsAt` | ISO \| null | Fim do ciclo da cota. |
| `banReasonCode` | number \| null | `code` do nó `<failure>` no login (402: 101–106). |
| `banEndsAt` | ISO \| null | Fim do banimento temporário (402: agora + `expire` segundos). |
| `firstConnectedAt` | ISO \| null | Primeira conexão com as credenciais atuais; persistido no broker junto com a impressão digital das credenciais. Zerado em logout/wipe, recomeça quando as credenciais no `open` são outras (novo vínculo, reset interrompido) e é descartado no boot se não houver credenciais pareadas. A API aceita o valor como verdade: ele nunca sobrevive a um novo vínculo. |

`lastError` ganhou `TEMPORARILY_BANNED` (402), `LOCKED` (403, antes `FORBIDDEN`) e `BANNED` (406): o broker não reconecta sozinho. No 402 nem o status/QR sobem a sessão antes de `banEndsAt`; no 403/406, no máximo uma tentativa sob demanda a cada 10 min. Detalhes em [`apps/whatsapp-broker/README.md`](../apps/whatsapp-broker/README.md).

Fora do contrato atual:

- `poll`: passa pelo schema, mas o transporte recusa com `DIRECT_ROUTE_UNAVAILABLE` (status 415) e a API não tem rota de enquetes.
- `createPoll` (`/send-poll`), `checkRecipient` (`/exists`), `getGroups` (`/groups`), `getMetrics` (`/metrics`) e `connectInstance` (`/pair`) existem no cliente/transporte, mas nenhuma rota da API os chama.

## Broker → API (webhook)

Rota: `POST /api/integrations/whatsapp/webhook` (alias `POST /api/webhooks/whatsapp`; `GET /api/webhooks/whatsapp` responde ao desafio de verificação), em `apps/api/src/routes/webhooks.ts`. Corpo de até 1 MB (`apps/api/src/app/security.ts`). Rate limit por IP em janelas de 10 s: requisições **sem**
credencial válida, 60; requisições do broker autenticadas (chave e, quando exigida, assinatura HMAC válidas —
`features/whatsapp-inbound/routes/webhook-auth.ts`), 3000 (`WHATSAPP_WEBHOOK_AUTHENTICATED_RATE_LIMIT_MAX`), porque o
broker faz um POST por evento e reenvia o spool no boot. O webhook autenticado também não conta no limiter global de
`/api` (produção); o não autenticado conta nos dois.

Autenticação (`features/whatsapp-inbound/routes/webhook-controller.ts`):

- **Chave**: `WHATSAPP_WEBHOOK_API_KEY` em `x-webhook-token`, `x-api-key`, `authorization` ou `x-authorization` (prefixo `Bearer` opcional), comparada em tempo constante. Sem chave configurada na API, a resposta é `503`.
- **Assinatura**: HMAC-SHA256 em hexadecimal do corpo bruto com `WHATSAPP_WEBHOOK_HMAC_SECRET`, em `x-webhook-signature` (prefixo `sha256=` opcional; também aceita `x-webhook-signature-sha256`, `x-signature` e `x-signature-sha256`). É obrigatória com `NODE_ENV=production` ou `WHATSAPP_WEBHOOK_ENFORCE_SIGNATURE=true`.
- **Tenant**: vem do mapeamento instância → tenant no banco (`features/whatsapp-inbound/services/resolve-webhook-context.ts`). O `instanceId` do evento é obrigatório; `x-tenant-id` e `tenantId` são só dicas e, se divergirem do dono da instância, o evento é rejeitado.

Eventos (campo `event`; o corpo pode ser um objeto ou um array de eventos):

- `WHATSAPP_MESSAGES_UPSERT`: caminho canônico e sempre ativo. Formato `{ event, instanceId, tenantId?, payload: { type, messages: [WAMessage, ...] } }`, normalizado por `features/whatsapp-inbound/services/baileys-raw-normalizer.ts`. A variável `WHATSAPP_RAW_FALLBACK_ENABLED` é lida em `apps/api/src/config/feature-flags.ts`, mas nada a consulta.
- `WHATSAPP_MESSAGES_UPDATE`: acks das mensagens enviadas em `payload.raw.updates[]` (`{ key, update: { status } }`), processados em `routes/webhook/process-messages-update.ts`. Envie o status como texto (`PENDING`, `SENT`, `DELIVERED`, `READ`, `FAILED`): o mapa numérico de `services/baileys-status-normalizer.ts` (1→SENT, 2→DELIVERED, 3→READ) não coincide com o enum `WAMessageStatus` do Baileys. Ack de **erro 463** (NACK do servidor: conta restrita para novos contatos, ou contato sem `tctoken`) vem como `update: { status: "FAILED", messageTimestamp, error: "463", errorText: "Your account has been restricted" }`; o broker nunca reenvia essa mensagem e, logo depois do ack, manda um `WHATSAPP_INSTANCE_STATE` com a restrição consultada no WhatsApp.
- `WHATSAPP_INSTANCE_STATE`: `{ event, instanceId, tenantId, payload: { restrictionActive, restrictionEndsAt, restrictionType, newChatCapStatus, newChatQuotaTotal, newChatQuotaUsed, newChatCycleEndsAt, banReasonCode, banEndsAt, firstConnectedAt, lastError, status, connected, phoneNumber, timestamp } }` — os mesmos campos planos da instância (tabela acima), `timestamp` em ms. `phoneNumber` (dígitos; `null` sem vínculo) deixa a API detectar troca de número pelo webhook, sem esperar o `GET /instances`. Enviado quando algum desses campos muda, deduplicado (conteúdo igual não é reenviado), na mesma fila por instância e com a mesma assinatura e retry dos outros eventos. A API guarda o estado em `whatsapp_instances.metadata.outreach` e registra `RESTRICTION_DETECTED` / `RESTRICTION_CLEARED` / `CAP_WARNING`; uma API sem esse tratamento cai em "outros tipos são ignorados" (2xx, sem retry). Se um evento se perder, os mesmos campos estão em `GET /instances`.
- `POLL_CHOICE` (`routes/webhook/process-poll-choice-event.ts`) e o envelope normalizado `MESSAGE_INBOUND`/`MESSAGE_OUTBOUND` (`routes/webhook/normalize-contract-event.ts`) continuam aceitos. Outros tipos são ignorados.

Ingestão: cada mensagem normalizada vira um job durável na tabela `inboundWebhookJob` (`enqueueInboundWebhookJob` em `features/whatsapp-inbound/services/inbound-queue.ts`). O worker `startInboundWebhookWorker`, iniciado em `apps/api/src/server.ts`, processa os jobs com `ingestInboundWhatsAppMessage` (contato, ticket, mensagem e eventos Socket.IO). A resposta do webhook não espera esse processamento.

Respostas do webhook: `204` em caso de sucesso; `200 {"ok":true,"received":0,"persisted":0}` para lote vazio; `400 INVALID_WEBHOOK_JSON`; `401` para chave ou assinatura inválida; `403` se alguma instância do lote não for reconhecida (os demais eventos do lote já foram processados); `429` no rate limit; `503` quando o webhook não está configurado ou o enfileiramento falha (neste caso com `Retry-After: 5`). O broker repete em erro de rede, `408`, `429` e `5xx` (backoff exponencial 1 s → 60 s, respeitando `Retry-After`, até 10 tentativas ≈ 4 min, com a fila da instância parada para manter a ordem) e não repete os demais `4xx`. No encerramento, os eventos não entregues são gravados em disco e reenviados no boot seguinte, antes dos novos: a entrega é "pelo menos uma vez" — a API precisa tolerar o mesmo evento duas vezes (mensagens e acks são deduplicados pelo id do WhatsApp).

## Outros pontos

- `POST /api/integrations/whatsapp/instances/:instanceId/messages` devolve `409 INSTANCE_DISCONNECTED` (com `status` e `connected` em `error.details`) quando a instância está offline (`apps/api/src/routes/integrations/whatsapp.messages.ts`).
- A API não depende do pacote Baileys: a decifragem de mídia (`mediaKey`/`directPath`) e de votos de enquete é feita em `apps/api/src/lib/whatsapp-crypto` (ver o README do módulo). Os payloads do broker continuam no formato Baileys.

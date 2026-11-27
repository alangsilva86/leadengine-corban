# Broker WhatsApp (`@leadengine/whatsapp-broker`)

Serviço que conecta números de WhatsApp por **QR code** usando o [Baileys](https://github.com/WhiskeySockets/Baileys)
(`baileys@7.0.0-rc14`, versão fixa) e expõe a API HTTP que o `apps/api` já consome. A API e o web funcionam sem
alterações: o operador cria a instância em **/channels**, o QR aparece no assistente, o celular lê o QR, a
instância fica `connected`, as mensagens recebidas chegam no webhook da API e os envios/acks funcionam.

```
web (/channels) ──► API (4000) ──HTTP + X-API-Key──► broker (4100) ──WebSocket──► WhatsApp
                      ▲                                   │
                      └──── webhook assinado (HMAC) ◄─────┘
```

## Rodando localmente

```bash
pnpm install
cp apps/whatsapp-broker/.env.example apps/whatsapp-broker/.env   # defina BROKER_API_KEY
pnpm broker:dev                                                   # tsx watch, porta 4100
```

Na API (`apps/api/.env.local`), aponte para o broker com as **mesmas** chaves:

| API (`apps/api`)                 | Broker (`apps/whatsapp-broker/.env`) |
|----------------------------------|--------------------------------------|
| `WHATSAPP_BROKER_URL=http://localhost:4100` | `PORT=4100`               |
| `WHATSAPP_BROKER_API_KEY`        | `BROKER_API_KEY`                     |
| `WHATSAPP_WEBHOOK_API_KEY`       | `BROKER_WEBHOOK_API_KEY` (vazio nos dois lados = usa a chave do broker) |
| `WHATSAPP_WEBHOOK_HMAC_SECRET`   | `BROKER_WEBHOOK_HMAC_SECRET`         |
| `WHATSAPP_BROKER_WEBHOOK_URL` (default `http://localhost:4000/api/integrations/whatsapp/webhook`) | `BROKER_WEBHOOK_URL` (só para instâncias sem URL própria) |

Outros comandos (na raiz): `pnpm build:broker`, `pnpm start:broker` (roda `dist/`, lê `.env` se existir),
`pnpm test:broker`, `pnpm --filter @leadengine/whatsapp-broker typecheck`. O `pnpm dev` da raiz **não** sobe o
broker (ele exige chaves); rode `pnpm broker:dev` em outro terminal.

Teste rápido:

```bash
curl -s localhost:4100/health                                   # {"ok":true} (público)
curl -s -H "X-API-Key: $BROKER_API_KEY" localhost:4100/instances  # {"instances":[]}
```

## Variáveis de ambiente

| Variável | Obrigatória | Default | Descrição |
|---|---|---|---|
| `BROKER_API_KEY` | sim | — | Esperada em `X-API-Key` (ou `Authorization: Bearer`) em todas as rotas, menos `GET /health`. Comparação em tempo constante. Sem ela o broker não sobe. |
| `PORT` / `HOST` | não | `4100` / `0.0.0.0` | Endereço HTTP. |
| `BROKER_DATA_DIR` | não | `./data` (Docker: `/data`) | Registro das instâncias, credenciais do WhatsApp, journal de `Idempotency-Key` e spool de webhooks. **Nunca versionar**; em Docker, volume. |
| `BROKER_WEBHOOK_URL` | não | — | Webhook usado quando a instância não tem `webhookUrl` (a API envia um no create). |
| `BROKER_WEBHOOK_API_KEY` | não | `BROKER_API_KEY` | Enviada em `x-api-key` nos webhooks. Igual a `WHATSAPP_WEBHOOK_API_KEY` da API. |
| `BROKER_WEBHOOK_HMAC_SECRET` | em produção | — | Assina cada webhook. Igual a `WHATSAPP_WEBHOOK_HMAC_SECRET`. Com `NODE_ENV=production` (padrão da imagem Docker) o broker **não sobe** sem ela — a API rejeitaria todo webhook sem assinatura (401). Fora de produção sobe com aviso. |
| `BROKER_FORWARD_GROUPS` | não | `false` | Encaminha mensagens de grupos (`@g.us`). |
| `BROKER_FORWARD_HISTORY` | não | `false` | Encaminha o histórico sincronizado (`messages.upsert` tipo `append`). |
| `BROKER_BROWSER_NAME` | não | `LeadEngine` | Nome exibido no celular em "Aparelhos conectados". |
| `BROKER_LOG_LEVEL` | não | `info` | Nível do log (pino, JSON). |
| `BROKER_BAILEYS_LOG_LEVEL` | não | `warn` | Nível do log interno do Baileys. |
| `BROKER_MEDIA_ALLOWED_HOSTS` | não | — (qualquer host público) | Hosts de onde o `send-media` aceita baixar `media.url`, separados por vírgula: `host`, `host:porta`, URL completa ou `*.dominio` (só subdomínios). Mesmo formato de `WHATSAPP_MEDIA_ALLOWED_HOSTS` da API — normalmente o host do storage (`S3_ENDPOINT`), ex.: `*.supabase.co`. Entrada inválida impede o boot. Ver "Mídia de envio (SSRF)". |
| `BROKER_WA_VERSION` | não | — | Fixa a versão do WhatsApp Web (`2.3000.x`). Sem ela: `web.whatsapp.com/sw.js` → master do Baileys → versão embutida (o log diz qual fonte foi usada). Útil quando aparece "Connection Failure" no login. |

## API HTTP (contrato com `apps/api`)

Toda resposta de sucesso é JSON (ou binário no download de mídia). Erros: `{"error":{"code","message","requestId"}}`
com status HTTP significativo; alguns códigos trazem também `reason` (repetido em `details.reason`, o formato de erro da
API). Ids de instância vêm da API (podem ter espaço, acento, `/`, `@`) e vão
codificados na URL; o broker devolve o id exatamente como recebeu.

Instância (objeto **plano** — a API trata qualquer objeto aninhado com `id`/`status`/`metadata` como outra
instância, e lê `code` como QR):

```json
{ "id": "loja-centro", "instanceId": "loja-centro", "name": "Loja Centro", "tenantId": "t1",
  "status": "qr_required", "connected": false, "phoneNumber": null, "jid": null,
  "qr": "data:image/png;base64,…", "qrExpiresAt": "2026-11-25T12:01:00.000Z",
  "createdAt": "…", "lastActivity": null, "lastDisconnect": null, "lastError": null,
  "restrictionActive": false, "restrictionEndsAt": null, "restrictionType": null,
  "newChatCapStatus": null, "newChatQuotaTotal": null, "newChatQuotaUsed": null, "newChatCycleEndsAt": null,
  "banReasonCode": null, "banEndsAt": null, "firstConnectedAt": null }
```

`status` ∈ `connected` | `connecting` | `disconnected` | `qr_required`. `lastError`: `PASSKEY_REQUIRED`, `LOGGED_OUT`,
`BAD_SESSION`, `CONNECTION_REPLACED`, `QR_EXPIRED`, `START_FAILED` (diagnóstico) e os bloqueios da conta
`TEMPORARILY_BANNED` (402), `LOCKED` (403) e `BANNED` (406), que desligam a reconexão automática (ver Sessões).

Sinais da conta (todos planos; também vão no webhook `WHATSAPP_INSTANCE_STATE`):

| Campo | Origem no Baileys | Significado |
|---|---|---|
| `restrictionActive`, `restrictionEndsAt` (ISO), `restrictionType` | `connection.update.reachoutTimeLock` e `sock.fetchAccountReachoutTimelock()` | WhatsApp bloqueou novos contatos ("reachout timelock"). Sem expiração informada: agora + 60 s, como o WhatsApp Web (a API soma a margem dela). `restrictionType` = `enforcementType` (`DEFAULT`, `BIZ_QUALITY`…). |
| `newChatCapStatus` (`NONE`/`FIRST_WARNING`/`SECOND_WARNING`/`CAPPED`), `newChatQuotaTotal`, `newChatQuotaUsed`, `newChatCycleEndsAt` (ISO) | `message-capping.update` e `sock.fetchNewChatMessageCap()` (`capping_status`, `total_quota`, `used_quota`, `cycle_end_timestamp`) | Cota de conversas novas. `null` = o WhatsApp nunca informou (conta sem o recurso). |
| `banReasonCode`, `banEndsAt` (ISO) | fechamento `402` (nó `<failure>`: `code` 101–106 e `expire` em segundos, em `lastDisconnect.error.data`) | Banimento temporário; `banEndsAt` = agora + `expire`. Zerados quando a conta volta a conectar. |
| `firstConnectedAt` (ISO) | primeiro `connection: 'open'` com as credenciais atuais | Persistido em `meta.json` com a impressão digital das credenciais (hash da chave pública de identidade, `firstConnectedCredsId`). Sobrevive a restart e reconexões; zerado em logout/wipe e recomeça se as credenciais no `open` forem outras (novo vínculo, reset que não chegou ao disco). No boot, instância sem credenciais pareadas não guarda data nem sinais. A API aceita o valor como verdade, então ele nunca sobrevive a um novo vínculo. |

A restrição e a cota são consultadas ao conectar; a cota (e a restrição, se ativa) de novo a cada 30 min enquanto
conectado. Cada consulta tem timeout de 15 s e falhas só vão para o log — nunca derrubam a sessão.

| Rota | Comportamento |
|---|---|
| `GET /health` | Público. `200 {"ok":true}`. |
| `GET /instances?tenantId=` (ou `X-Tenant-Id`) | `200 {"instances":[…]}` só do tenant; sem tenant, todas. |
| `POST /instances?tenantId=` `{name,id,instanceId,webhookUrl}` | Cria, persiste e já inicia a sessão (QR em 1–3 s). `201 {"instance"}`; mesmo id e tenant → `200` (idempotente); id de outro tenant → `409 INSTANCE_ALREADY_EXISTS`. |
| `GET /instances/:id/qr.png` e `/status` | JSON com o estado + `qr`, `qrCode`, `qrExpiresAt`, `expiresAt`. Se a sessão não está rodando nem conectada, **inicia sob demanda** e responde `connecting` (o web tenta de novo a cada 4 s). `404 INSTANCE_NOT_FOUND`. |
| `POST /instances/:id/logout` | Conectado: desloga no WhatsApp e apaga as credenciais → `200 {"ok":true}`. Não conectado: encerra o que estiver rodando, apaga credenciais e responde `409 SESSION_NOT_CONNECTED` (a API trata como "já desconectado"). O registro continua; o próximo QR inicia do zero. |
| `POST /instances/:id/session/wipe` | Fecha o socket e apaga as credenciais. `200 {"ok":true}`. |
| `DELETE /instances/:id` | Logout (se conectado), apaga credenciais e o registro. `200 {"ok":true}`. |
| `POST /instances/:id/send-text` | `{to:"+55…", type:text\|template\|location\|contact, text/message, location, contact/contacts}`. Resolve o JID com `onWhatsApp` (testa o número com e sem o 9º dígito em celulares brasileiros; cache de 24 h). `200 {"id","messageId","status":"SENT","timestamp"}` — `id` é o id do WhatsApp; **nunca** ecoa `externalId`. `Idempotency-Key` repetida em 24 h devolve a mesma resposta sem reenviar (header `Idempotent-Replayed: true`), **inclusive depois de um restart** (ver "Idempotência persistente"). Erros: `409 SESSION_NOT_CONNECTED`, `422 INVALID_TO`, `400 INVALID_PAYLOAD`, `502 RECIPIENT_LOOKUP_FAILED`, `502 SEND_FAILED` (o Baileys recusou o envio; falha não fica na idempotência) e `502 SEND_OUTCOME_UNKNOWN` (a chave pertence a um envio que estava no ar quando o broker morreu: o resultado é desconhecido e o broker **não** reenvia). O broker não bloqueia envios por restrição: só expõe os sinais, e quem decide é a API. |
| `POST /instances/:id/send-media` | Igual, com `type` image/video/audio/document e `media:{url,mimetype,fileName}` + `caption`. Áudio ogg/opus vai como mensagem de voz (sem legenda). O broker baixa `media.url` ele mesmo (com a proteção da seção "Mídia de envio (SSRF)") e entrega o arquivo ao Baileys. Erros extras, todos antes de qualquer envio: `400 MEDIA_URL_NOT_ALLOWED` com `reason` (`PROTOCOL_NOT_ALLOWED`, `CREDENTIALS_NOT_ALLOWED`, `HOST_NOT_ALLOWED`, `PRIVATE_ADDRESS`), `413 MEDIA_TOO_LARGE` (> 100 MB) e `424 MEDIA_FETCH_FAILED` com `reason` (`DNS_LOOKUP_FAILED`, `NETWORK_ERROR`, `HTTP_STATUS`, `TOO_MANY_REDIRECTS`, `EMPTY_BODY`, `TIMEOUT` — 60 s). São 4xx de propósito: a API trata 5xx de envio como "resultado incerto", e aqui é certo que nada saiu. |
| `POST /instances/:id/media/download` | `{directPath, mediaKey (base64), mediaType: IMAGE\|VIDEO\|AUDIO\|DOCUMENT\|STICKER}` → binário com `Content-Type` detectado e `Content-Length`. `directPath` é um caminho do CDN (ganha `/` inicial se faltar) ou uma URL `https://*.whatsapp.net` — qualquer outro destino é `400 INVALID_MEDIA_REQUEST` (sem isso o broker buscaria URLs arbitrárias: SSRF). Limite de 100 MB (`413 MEDIA_TOO_LARGE`) e 60 s (`504 MEDIA_DOWNLOAD_TIMEOUT`); demais falhas `502 MEDIA_DOWNLOAD_FAILED`. Não precisa de sessão conectada. |
| `POST /instances/:id/pair` `{phoneNumber}` | Pareamento por código (a API ainda não usa): `200 {"pairingCode":"ABCD1234"}`. |

## Webhook (broker → API)

`POST <webhookUrl da instância | BROKER_WEBHOOK_URL>` com `Content-Type: application/json`,
`x-api-key: <BROKER_WEBHOOK_API_KEY>` e, com segredo, `x-webhook-signature: sha256=<hex HMAC-SHA256(segredo, corpo)>`
calculado sobre os bytes exatos enviados (mesmo algoritmo de `webhook-controller.ts`). Todo evento leva
`instanceId` e `tenantId` no topo.

- **Mensagens recebidas** — `{"event":"WHATSAPP_MESSAGES_UPSERT","instanceId","tenantId","payload":{"type":"notify","messages":[WAMessage…],"timestamp":<ms>}}`.
  Buffers viram base64, `Long` vira número, `documentWithCaptionMessage` é desembrulhado. Endereços `@lid` são
  trocados pelo JID de telefone (`remoteJidAlt`/`participantAlt` ou o mapeamento LID→PN da sessão), com o LID
  original em `remoteJidLid`/`participantLid`. Ficam de fora: status, canais (`@newsletter`), listas de
  transmissão, grupos (sem `BROKER_FORWARD_GROUPS`), histórico (sem `BROKER_FORWARD_HISTORY`) e mensagens só de
  protocolo. Lotes de até 20 mensagens / 512 KB.
- **Acks de envio** — `{"event":"WHATSAPP_MESSAGES_UPDATE",…,"payload":{"raw":{"updates":[{"key":{"id","remoteJid","fromMe":true},"update":{"status":"SENT|DELIVERED|READ|FAILED|PENDING","messageTimestamp":<s>}}]}}}`.
  O status vai como **texto**: a API (`baileys-status-normalizer.ts`) mapeia números com um deslocamento em
  relação ao Baileys (1→SENT, 2→DELIVERED…), enquanto palavras passam por `normalizeBrokerStatus` e chegam certas.
  **Erro 463** (NACK assíncrono: conta restrita para novos contatos, ou contato sem `tctoken`; no Baileys chega como
  `status: ERROR` + `messageStubParameters: ['463', 'Your account has been restricted']`): o update vai com
  `"status":"FAILED","error":"463","errorText":"Your account has been restricted"`. A mensagem **nunca** é
  reenviada (reenviar conta como outra tentativa de contato). Depois do ack, o broker consulta
  `fetchAccountReachoutTimelock()` — o rc14 deveria fazer isso e não faz (o ramo do 463 vem antes) — e o resultado
  sai num `WHATSAPP_INSTANCE_STATE`, sempre depois do ack na fila.
- **Estado da instância** — `{"event":"WHATSAPP_INSTANCE_STATE","instanceId","tenantId","payload":{restrictionActive,
  restrictionEndsAt, restrictionType, newChatCapStatus, newChatQuotaTotal, newChatQuotaUsed, newChatCycleEndsAt,
  banReasonCode, banEndsAt, firstConnectedAt, lastError, status, connected, phoneNumber, timestamp}}` (campos planos,
  iguais aos da instância; `timestamp` em ms; `phoneNumber` permite à API detectar troca de número na hora). Enviado quando qualquer um desses campos muda — deduplicado: o mesmo conteúdo
  não é reenviado. O QR não vai no evento e, durante o pareamento, o status informado fica `disconnected`, então QRs
  novos não geram eventos. Mesma fila, assinatura e retry dos outros eventos; se um evento se perder, os mesmos
  campos estão em `GET /instances`.
- **Entrega** — fila por instância (ordem preservada). Erro de rede, 408, 429 e 5xx são retentados com backoff
  exponencial (1 s, 2 s, 4 s… teto 60 s, respeitando `Retry-After`), até 10 tentativas (~4 min: cobre um restart
  da API). Outros 4xx (401 chave ou assinatura, 403 instância desconhecida) não são retentados e ficam no log. Fila
  cheia (1000 por instância) descarta o evento mais antigo ainda não enviado.
- **Encerramento** — o que não foi entregue vai para `BROKER_DATA_DIR/webhook-spool.json` (mesmos bytes e
  assinatura) e é reenfileirado no próximo boot antes de qualquer evento novo. Entrega "pelo menos uma vez": o
  evento que estava no ar no SIGTERM pode chegar duas vezes (a API deduplica pelo id do WhatsApp).
- O QR **não** é enviado: a API consulta `GET /instances` e o QR.

## Sessões

- Uma sessão Baileys por instância (início idempotente). QR: o primeiro vale 60 s, os seguintes 20 s.
- Quedas: `515` (logo após ler o QR) reinicia na hora (a partir do 3º seguido sem conectar, com backoff, para não
  girar em loop); `401` (aparelho removido no celular) e `411` apagam as credenciais e param; `440` (outra conexão
  assumiu) para; `408` sem pareamento (QRs esgotados) para — a próxima leitura do QR reinicia; demais quedas com
  aparelho pareado reconectam com backoff (1 s → 30 s, com jitter).
- `500` **não** apaga credenciais: o Baileys usa 500 para todo `stream:error` sem código e para erros internos sem
  status, quase sempre transitórios (apagar exigiria novo QR e um novo aparelho vinculado). Reconecta com backoff;
  3 quedas 500 seguidas sem conectar param em `lastError: BAD_SESSION`, credenciais mantidas (o status/QR sob
  demanda tenta de novo; wipe/logout recomeça do zero).
- Logout/wipe são exclusivos: um `start` pedido no meio (ex.: o web consultando o QR) espera o fim, e nunca sobe
  com as credenciais que estão sendo apagadas; escritas atrasadas do socket antigo são descartadas. O `meta.json`
  é zerado **antes** de apagar as credenciais. Instância apagada (`DELETE`) não sobe socket depois.
- Conta bloqueada no login (credenciais mantidas, sem reconexão automática):
  - `402` → `TEMPORARILY_BANNED` com `banReasonCode`/`banEndsAt`. Nem o boot nem o status/QR sobem a sessão antes
    de `banEndsAt` (sem `expire`: 1 h); depois disso ela sobe sob demanda (GET status/QR), não sozinha.
  - `403` → `LOCKED` e `406` → `BANNED`. Nunca reconecta sozinho (nem no boot); sob demanda, no máximo uma
    tentativa a cada 10 min (o assistente do web consulta o QR a cada 4 s).
  - O bloqueio fica em `meta.json` (restart não reconecta antes da hora) e some quando a conta volta a conectar ou
    em logout/wipe. Pareamento por código não passa pelo bloqueio.
- No boot, reconecta as instâncias que já têm aparelho pareado (menos as bloqueadas, acima); as outras sobem sob
  demanda.
- `SIGTERM`/`SIGINT`: para de aceitar conexões e espera as requisições em andamento (envios) por até 4 s, fecha os
  sockets **sem deslogar**, tenta entregar os webhooks por até 4 s e grava o restante no spool. Saída forçada aos
  9 s (cabe no `stop_grace_period` padrão de 10 s do Docker).

## Idempotência persistente

`Idempotency-Key` (a API manda o id interno da mensagem) é por instância, vale 24 h e fica em
`BROKER_DATA_DIR/idempotency.jsonl` — um journal append-only, uma linha JSON por mudança:

1. validação, sessão conectada, consulta do número e download da mídia acontecem **sem** gravar nada (se falharem,
   nada saiu e a API pode repetir com a mesma chave);
2. imediatamente antes do `sendMessage`, a linha `"p"` (em andamento) é gravada e o broker **espera a escrita
   terminar** antes de enviar;
3. depois, `"d"` com a resposta (repetições devolvem a mesma resposta) ou `"x"` se o Baileys recusou (chave liberada:
   mesma regra de antes — falha não fica na idempotência).

Sem `fsync` por envio: o `write()` concluído já está no kernel, que sobrevive à morte do processo (OOM, SIGKILL,
crash) — o caso que importa aqui. Só uma queda da máquina inteira pode perder as últimas linhas, e um `fsync` em todo
envio custaria milissegundos por mensagem em volume de rede (Railway) para cobrir apenas esse caso. Custo por envio
com chave: duas escritas pequenas no fim do arquivo.

No boot o journal é recarregado (vale a última linha de cada chave), chaves expiradas são descartadas, no máximo
50 000 chaves ficam (as mais antigas saem) e o arquivo é reescrito compactado (temporário + `fsync` + `rename`). A
compactação também roda sozinha quando as linhas acrescentadas passam de max(1000, 2 × chaves vivas), e o `DELETE`
da instância tira as chaves dela do disco. Linha ilegível (ex.: a última, cortada por um SIGKILL no meio da escrita —
o envio dela não chegou a sair) é ignorada; o arquivo original vai para `idempotency.jsonl.corrupt-<timestamp>` e o
boot segue. Arquivo ilegível ou maior que 128 MB: log de erro, quarentena e idempotência recomeça vazia — nunca
derruba o boot. Falha de disco ao gravar vai para o log e o envio continua (a idempotência segue valendo em memória).

**Chave "em andamento" encontrada no boot** (o processo morreu entre o `"p"` e o resultado): o envio pode ou não ter
chegado ao WhatsApp, e o broker não tem como saber. Reenviar arriscaria mensagem duplicada para o contato (pior para
o número do que uma mensagem a menos); responder "enviado" sem o id do WhatsApp seria mentir. Então todo retry com
essa chave recebe `502 SEND_OUTCOME_UNKNOWN`, sem reenviar, até a chave expirar (24 h desde o início do envio) — o
log de boot diz quantas chaves estão nesse estado. 5xx de propósito: a API trata 5xx de envio como resultado incerto
(mensagem fica `PENDING` aguardando conciliação, não vira falha nem é reenviada). Se a mensagem saiu, os acks dela
chegam pelo webhook com o id do WhatsApp; decidir reenviar com uma chave nova é com o operador.

## Mídia de envio (SSRF)

Antes o Baileys baixava `media.url` de dentro da rede do broker para qualquer destino. Agora o broker baixa a URL
ele mesmo (`src/media/outbound.ts`) e entrega um Buffer ao Baileys — que nunca recebe uma URL para buscar. A API
valida a URL do lado dela; isto é defesa em profundidade:

- `https:` sempre; `http:` só com `NODE_ENV` diferente de `production`. Sem usuário/senha na URL.
- Com `BROKER_MEDIA_ALLOWED_HOSTS`, só os hosts listados.
- **Todos** os endereços que o DNS devolve precisam ser públicos: nada de privado (`10/8`, `172.16/12`, `192.168/16`),
  loopback, link-local (inclui `169.254.169.254`, metadata da nuvem), CGNAT (`100.64/10`), `0/8`, multicast,
  reservados, documentação, IPv6 ULA (`fc00::/7`, inclui `fd00:ec2::254`), link-local, site-local, multicast, Teredo,
  nem IPv4 embutido em IPv6 (`::ffff:…`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) apontando para essas faixas. IP
  literal na URL passa pela mesma regra.
- **DNS rebinding**: o host é resolvido uma vez por salto e a conexão usa exatamente os endereços validados (`lookup`
  fixado, sem pool de conexões); um DNS que muda a resposta entre a validação e o `connect` não tem efeito.
- Redirecionamentos: até 3, cada salto validado de novo (inclusive o DNS).
- Limite de 100 MB (`Content-Length` declarado ou contado no corpo) e 60 s no total (DNS incluído).
- Exceção, igual à da API: fora de produção, um host listado em `BROKER_MEDIA_ALLOWED_HOSTS` **sem curinga** pode
  resolver para IP interno (MinIO/Supabase local, ex.: `BROKER_MEDIA_ALLOWED_HOSTS=minio:9000`). Em produção, nunca.

O arquivo inteiro fica em memória durante o envio (como o Baileys já fazia ao baixar a URL).

## Persistência e limites conhecidos (piloto)

- **Armazenamento**: `BROKER_DATA_DIR/instances/<base64url do id>/meta.json` + `auth/` (credenciais no mesmo layout do
  `useMultiFileAuthState`, mas com escrita atômica: arquivo temporário + `rename`, e `fsync` do `creds.json`).
  Rajadas de `creds.update` (pre-keys, sync de app state) viram no máximo uma gravação do `creds.json` em curso e uma
  na fila, sempre com o estado mais novo. O cache das chaves Signal é um por credencial e sobrevive às reconexões
  (o padrão do Baileys criava um por socket, com um `setInterval` nunca limpo que prendia o cache na memória).
  O `meta.json` guarda também `firstConnectedAt` (+ `firstConnectedCredsId`) e `accountState` (último estado conhecido
  de restrição, cota e bloqueio de login), para o restart não "esquecer" nada nem mandar à API um estado zerado.
  `BROKER_DATA_DIR/webhook-spool.json` guarda os webhooks não entregues no encerramento (some ao ser reenfileirado).
  `BROKER_DATA_DIR/idempotency.jsonl` guarda as `Idempotency-Key` de envio (ver "Idempotência persistente").
  Arquivo ilegível é movido para `*.corrupt-<timestamp>` em vez de ser descartado em silêncio.
- **Uma réplica só**, com o diretório em volume persistente. Duas réplicas com as mesmas credenciais se derrubam
  (`440 connectionReplaced`). **Antes de rodar mais de uma réplica ou ir para produção de verdade é preciso um
  armazenamento de credenciais em banco (Postgres)** implementando a interface `AuthenticationState`.
- **Motor**: o Baileys 7 ainda é release candidate. O contrato HTTP/webhook acima não depende do Baileys; o plano
  para crescer (mais números, menos risco de protocolo) é trocar o motor por um broker em
  [whatsmeow](https://github.com/tulir/whatsmeow) mantendo o mesmo contrato, sem mudanças na API.
- **Passkey**: desde 30/06/2026 o WhatsApp pode exigir confirmação por passkey ao vincular algumas contas, e o
  Baileys não implementa esse passo (issues #2672 e #2886). O broker detecta o pedido (`lastError: PASSKEY_REQUIRED`
  + log de erro); o vínculo não conclui. Contorno possível (não garantido): remover a passkey da conta no celular e
  gerar um novo QR, ou usar outro número.
- O cache de JIDs fica em memória (um restart esquece; só custa uma consulta `onWhatsApp`).
- `SEND_FAILED` libera a chave (retry reenvia). Se o Baileys lançar depois de o frame já ter saído (conexão caiu no
  exato momento), um retry pode duplicar — o mesmo comportamento de antes; só a morte do processo é coberta.
- WhatsApp Web não oficial: há risco de bloqueio do número por uso fora do padrão (envio em massa, spam).

## Docker

```bash
docker build -f apps/whatsapp-broker/Dockerfile -t leadengine-whatsapp-broker .   # contexto = raiz do monorepo
docker run --rm -p 4100:4100 -e BROKER_API_KEY=… -e BROKER_WEBHOOK_HMAC_SECRET=… \
  -v whatsapp_broker_data:/data leadengine-whatsapp-broker
```

Imagem `node:22-bookworm-slim`, `NODE_ENV=production` (exige `BROKER_WEBHOOK_HMAC_SECRET`), `BROKER_DATA_DIR=/data`,
`EXPOSE 4100`, `HEALTHCHECK` em `/health`. O último estágio do Dockerfile é o runtime. Sem instrução `VOLUME` e sem
cache mounts do BuildKit (incompatíveis com o builder do Railway): o volume é declarado no Compose
(`whatsapp_broker_data:/data`) ou no painel do Railway (mount path `/data`).

O container começa como root só no `docker-entrypoint.sh`: ele cria `/data`, passa o dono para o usuário `node`
quando o volume vem montado como root (caso do Railway) e troca para `node` com `setpriv` antes de iniciar o broker
— o processo do broker nunca roda como root, e **não** é preciso `RAILWAY_RUN_UID=0`. Rodando com `--user node`, o
entrypoint só executa o comando (o volume precisa então já pertencer ao `node`).

## Testes

`pnpm test:broker` (vitest). O Baileys é sempre substituído por sockets falsos — nenhum teste abre conexão com o
WhatsApp. Cobrem autenticação, todas as rotas e códigos de erro, o formato plano das instâncias (com o mesmo
algoritmo de varredura da API), idempotência, serialização do webhook, assinatura HMAC verificada por uma réplica
da validação da API, mapeamento de acks (inclusive o 463), retry/backoff, a máquina de estados das quedas
(inclusive 402/403/406), os sinais da conta com relógio falso (poll de 30 min e limpeza dos timers),
`WHATSAPP_INSTANCE_STATE` deduplicado, a persistência de `firstConnectedAt`, o 9º dígito, o journal de idempotência
(restart, chave em dúvida, arquivo corrompido, compactação), a proteção de `media.url` (faixas de IP, allowlist,
redirecionamento, DNS rebinding, tamanho e timeout contra um servidor HTTP local) e a gravação de credenciais em
rajada.

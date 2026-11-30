# Meta: Messenger, Instagram Direct e Lead Ads

Especificação de produto e contrato técnico da integração do LeadEngine com a Meta. Pesquisa de base (30/11/2026):
documentação da Meta (Graph API v27.0) e benchmark de UX de HubSpot, Intercom, Zendesk, respond.io, Kommo, Manychat,
Zoho, Salesforce, Pipedrive, RD Station, Chatwoot, Trengo e Front.

## 1. O que entregamos

| Capacidade | Como |
|---|---|
| Receber e responder mensagens do **Messenger** | Página do Facebook conectada; webhook `object=page` (`messages`, `messaging_referrals`, `message_echoes`, `message_reads`, `message_deliveries`, `message_reactions`, `messaging_postbacks`, `standby`) |
| Receber e responder **Instagram Direct** | Conta profissional do Instagram **vinculada a uma Página**; webhook `object=instagram` |
| Receber leads de **Lead Ads** (Facebook e Instagram) em tempo real | webhook `leadgen` → `GET /{leadgen_id}`; reconciliação a cada 3h; importação dos últimos 90 dias |
| Atribuir conversas e leads a anúncios | `referral` (Click-to-Messenger/Direct) e `ad_id`/`campaign_id` do lead |

Fora desta entrega (fase 2): Instagram **sem** Página (Unified Login/Instagram Login — envelope do webhook ainda
não documentado pela Meta), recuperação de conversas perdidas pela Conversations API, devolução de conversões ao
Meta pelo `leadgen_id` (o ID já fica gravado em `meta_lead_intakes`).

## 2. Decisões de produto (confronto das referências)

1. **Permissões em contexto, não tudo de uma vez.** Com Facebook Login for Business (`config_id`), um "não" em
   qualquer permissão derruba o login inteiro. Por isso há duas configurações: **mensagens** (conectar canais) e
   **leads** (pedida só quando o cliente liga Lead Ads). Anti-padrão nº 1 do benchmark.
2. **Checagem real dos pré-requisitos.** Ninguém no mercado verifica — todos só mostram texto de ajuda. Nós, logo
   após o login, conferimos por Página: função suficiente, Instagram vinculado, Instagram profissional e acesso às
   mensagens; e por formulário, o Leads Access (lendo um lead de verdade).
3. **Nunca tomar uma Página de outra conta em silêncio** (o Intercom faz isso). `meta_assets.externalId` é único:
   a linha aparece desabilitada com "Já conectada em outra conta do LeadEngine".
4. **Um login conecta Messenger e Instagram** da mesma Página; o cliente escolhe por checkbox.
5. **Lead Ads**: mapeamento automático com sugestões (CPF, benefício, nascimento), amostra real de resposta ao lado
   de cada pergunta, nada descartado (pergunta sem destino vai para "Respostas do formulário"), mudança vale para
   os próximos leads.
6. **Duplicidade**: identificamos a pessoa por **CPF › telefone › e-mail**; completamos campos vazios, nunca
   sobrescrevemos, registramos "Novo envio do formulário X" e mantemos o dono. **Nenhum lead é descartado.**
7. **Importação de 90 dias** desligada por padrão, mostra quantos leads existem e pode ser feita depois — não é
   escolha irreversível (anti-padrão do HubSpot).
8. **Lead de teste lido como lead real**: o teste da Meta pode passar mesmo com o Leads Access bloqueado; nosso
   teste cria o lead pela Graph (`POST /{form_id}/test_leads`) e o lê com o nosso token, mostrando cada etapa.
9. **Erros em português, com ação.** Código cru só em "Detalhes técnicos" (`services/integrations/meta/errors.ts`).
10. **Janela de resposta visível** no composer: 24h após a última mensagem do cliente, 7 dias quando a conversa veio
    de anúncio; depois disso, resposta humana com a tag `HUMAN_AGENT` (só com `META_HUMAN_AGENT_ENABLED`) e, por
    fim, composer bloqueado com explicação. Nunca iniciamos conversa nesses canais.
11. **Reconectar preserva tudo** (filas, mapeamentos, regras) e dispara a reconciliação dos leads do período.

## 3. Configuração da plataforma (uma vez, pelo LeadEngine)

App da Meta tipo Business, do portfólio verificado do LeadEngine (Tech Provider). Casos de uso: Messenger, "Gerenciar
mensagens e conteúdo no Instagram", Lead Ads. Acesso avançado: `pages_show_list`, `pages_manage_metadata`,
`pages_read_engagement`, `pages_messaging`, `instagram_basic`, `instagram_manage_messages`, `business_management`,
`leads_retrieval`, `pages_manage_ads`, `ads_read`; recursos "Business Asset User Profile Access" e "Human Agent".

Configurações do Facebook Login for Business (token de usuário do sistema, sem expiração):

- **Mensagens** (`META_LOGIN_CONFIG_ID_MESSAGING`): Páginas + contas do Instagram; `pages_show_list`,
  `pages_manage_metadata`, `pages_read_engagement`, `pages_messaging`, `instagram_basic`,
  `instagram_manage_messages`, `business_management`.
- **Leads** (`META_LOGIN_CONFIG_ID_LEADS`): Páginas + contas de anúncio; `pages_show_list`, `pages_manage_metadata`,
  `pages_read_engagement`, `pages_manage_ads`, `leads_retrieval`, `ads_read`, `business_management`.

Variáveis: ver `apps/api/src/config/meta.ts`. URLs a cadastrar no app:

- Webhook: `https://<api>/api/webhooks/meta` (token = `META_WEBHOOK_VERIFY_TOKEN`), objetos `page` e `instagram`.
- Redirect do login: `https://<api>/api/integrations/meta/oauth/callback`.
- Deauthorize: `https://<api>/api/integrations/meta/deauthorize`.
- Exclusão de dados: `https://<api>/api/integrations/meta/data-deletion`.

## 4. Modelo de dados

Ver `packages/storage/prisma/schema.prisma` (bloco "Meta") e migrações `20270310000100`/`20270310000200`.

- `MetaAsset`: Página ou conta do Instagram conectada (token selado, status, `statusCode` estável, fila).
- `MetaAuthorization`: login aguardando a escolha das contas (30 min, consumido uma vez).
- `MetaWebhookEvent`: caixa de entrada durável do webhook (lease + retry exponencial, 8 tentativas).
- `ContactSocialIdentity`: PSID/IGSID do contato por ativo + `lastInboundAt` (janela) + `referral` (anúncio).
- `MetaLeadForm`: formulário com `fieldMapping`, roteamento e `recordConsent`.
- `MetaLeadIntake`: cada lead recebido; `leadgenId` único = idempotência.
- `ChannelType` ganhou `MESSENGER` e `INSTAGRAM` (ticket).

**Regra de ticket para canais da Meta**: um ticket aberto por contato **e por canal**. Ao receber mensagem, procura
ticket aberto do contato com `channel` igual e `metadata.meta.assetExternalId` igual; senão cria (direto no storage,
sem a regra geral de "um ticket aberto por contato", que é do WhatsApp). `ticket.metadata.meta`:

```json
{ "channel": "MESSENGER", "assetId": "<MetaAsset.id>", "assetExternalId": "<page_id|ig_id>", "pageId": "<page_id>",
  "scopedId": "<PSID|IGSID>", "username": "@handle_do_cliente|null",
  "assetName": "<nome da Página|conta do Instagram>", "assetUsername": "@nossa_conta (Instagram)|null (Messenger)",
  "assetPictureUrl": "<url>|null", "referral": { ... } | null }
```

## 5. API (contrato entre back e web)

Todas as respostas seguem `{ success: true, data }` / `{ success: false, error: { code, message, details? } }`.
Rotas com sessão exigem tenant; **escrita só ADMIN**, leitura ADMIN e SUPERVISOR.

### 5.1 Conexão

`GET /api/integrations/meta/status`

```ts
type MetaStatus = {
  configured: boolean;               // META_APP_ID/SECRET presentes
  leadsLoginAvailable: boolean;      // há config de login para leads
  humanAgentEnabled: boolean;
  assets: MetaAssetView[];
  attention: number;                 // ativos com status != ACTIVE
};
type MetaAssetView = {
  id: string;
  kind: 'FACEBOOK_PAGE' | 'INSTAGRAM_ACCOUNT';
  externalId: string;
  pageId: string;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  messagingEnabled: boolean;
  leadsEnabled: boolean;
  queueId: string | null;
  status: 'ACTIVE' | 'NEEDS_ATTENTION' | 'DISCONNECTED';
  issue: { code: string; title: string; action: string; helpUrl?: string } | null;
  lastEventAt: string | null;
  lastCheckedAt: string | null;
  connectedAt: string;
  connectedBy: { id: string; name: string } | null;
  grantedScopes: string[];
};
```

`POST /api/integrations/meta/oauth/start` body `{ purpose: 'messaging' | 'leads', reconnectAssetId?: string }`
→ `{ url: string, state: string }`. O web abre `url` num pop-up (600×720). `state` = base64url(JSON
{tenantId, userId, purpose, nonce, exp, reconnectAssetId?}) + "." + HMAC-SHA256(appSecret). Validade 15 min.

`GET /api/integrations/meta/oauth/callback?code&state` (público) — valida o `state`, troca o code por token
(`/oauth/access_token`), cria `MetaAuthorization` e responde HTML mínimo que faz
`window.opener.postMessage({ source: 'leadengine-meta', type: 'meta:authorized', authorizationId, purpose }, webOrigin)`
e fecha. Em erro/cancelamento (`error=access_denied`), `type: 'meta:error'` com `{ code, message }`. Sem `opener`
(pop-up bloqueado → web usou redirecionamento), redireciona para `${webOrigin}/channels/meta?authorization=<id>`
ou `?metaError=<code>`.

`GET /api/integrations/meta/authorizations/:id/assets` →

```ts
type MetaAuthorizationAssets = {
  authorizationId: string;
  purpose: 'messaging' | 'leads';
  grantedScopes: string[];
  missingScopes: string[];            // escopos esperados para o propósito que não vieram
  pages: Array<{
    pageId: string;
    name: string;
    pictureUrl: string | null;
    category: string | null;
    canConnect: boolean;              // tarefas MESSAGING/MODERATE (mensagens) ou ADVERTISE (leads)
    availability: 'AVAILABLE' | 'CONNECTED_HERE' | 'CONNECTED_ELSEWHERE' | 'INSUFFICIENT_ROLE';
    connectedAssetId: string | null;  // quando CONNECTED_HERE
    instagram: null | {
      igId: string;
      username: string;
      name: string | null;
      pictureUrl: string | null;
      availability: 'AVAILABLE' | 'CONNECTED_HERE' | 'CONNECTED_ELSEWHERE';
      connectedAssetId: string | null;
    };
  }>;
};
```

`POST /api/integrations/meta/assets` body
`{ authorizationId, selections: Array<{ pageId, messenger: boolean, instagram: boolean, leads: boolean, queueId?: string|null }> }`
→ `{ assets: MetaAssetView[], results: Array<{ pageId, ok: boolean, issue?: {...} }> }`. Para cada Página: obtém o
token da Página, `POST /{page-id}/subscribed_apps` com os campos de mensagens e/ou `leadgen`, cria/atualiza
`MetaAsset` (Página e, se marcado, Instagram). Para o Instagram, confirma acesso às mensagens
(`GET /{ig-id}/conversations?platform=instagram&limit=1` com o token da Página): sem acesso → ativo criado com
`NEEDS_ATTENTION` / `IG_MESSAGES_ACCESS_OFF`. Reconexão (`reconnectAssetId` ou Página já `CONNECTED_HERE`) só troca
token/escopos e volta status a ACTIVE, preservando fila e formulários. Autorização consumida (`consumedAt`).

`PATCH /api/integrations/meta/assets/:id` body `{ messagingEnabled?, leadsEnabled?, queueId? }` → `MetaAssetView`.

`POST /api/integrations/meta/assets/:id/check` → roda a verificação de saúde agora → `MetaAssetView`.

`DELETE /api/integrations/meta/assets/:id` → `DELETE /{page-id}/subscribed_apps` (melhor esforço), apaga o ativo
(e formulários, em cascata). Conversas e contatos permanecem.

`GET /api/integrations/meta/assets/:id/listen?since=<iso>` → `{ received: boolean, lastEventAt: string|null }`
(tela "Mande uma mensagem para a Página agora").

Callbacks públicos: `POST /deauthorize` e `POST /data-deletion` (`signed_request` HMAC-SHA256 com o segredo do app).
Deauthorize marca os ativos do usuário Meta como DISCONNECTED/`APP_REMOVED`; data-deletion apaga identidades sociais
do `user_id` e responde `{ url, confirmation_code }`.

### 5.2 Lead Ads

`GET /api/integrations/meta/assets/:assetId/forms?refresh=1` → sincroniza `GET /{page_id}/leadgen_forms`
(`id,name,status,locale,leads_count,created_time,questions{key,label,type,options}`) e devolve:

```ts
type MetaLeadFormView = {
  id: string; formId: string; pageId: string; assetId: string;
  name: string; status: string; locale: string | null; createdTime: string | null;
  leadsCount: number;                 // da Meta (90 dias)
  enabled: boolean;
  questions: Array<{ key: string; label: string; type: string }>;
  fieldMapping: Record<string, { target: CrmFieldTarget; origin: 'auto' | 'suggested' | 'manual' }>;
  queueId: string | null;
  ownerStrategy: 'ROUND_ROBIN' | 'FIXED' | 'UNASSIGNED';
  ownerId: string | null;
  tags: string[];
  recordConsent: boolean;
  stats: { received: number; lastLeadAt: string | null; failed: number };
  backfilledAt: string | null;
  issue: { code: string; title: string; action: string; helpUrl?: string } | null;
};
type CrmFieldTarget =
  | 'contact.fullName' | 'contact.firstName' | 'contact.lastName'
  | 'contact.phone' | 'contact.email' | 'contact.document' | 'contact.birthDate'
  | 'contact.city' | 'contact.state'
  | 'custom.benefitNumber' | 'custom.employer' | 'custom.agreement'
  | `custom.${string}`                // campo personalizado do lead (nome livre)
  | 'ignore';                         // vai só para "Respostas do formulário"
```

`GET /api/integrations/meta/forms/:formId/mapping-suggestion` → `{ fieldMapping, sample: Record<questionKey, string> | null }`
(auto-mapeamento + amostra mascarada do último lead real ou de teste).

`PUT /api/integrations/meta/forms/:formId` body `{ enabled?, fieldMapping?, queueId?, ownerStrategy?, ownerId?, tags?, recordConsent? }`
→ `MetaLeadFormView`. Valida: nome e telefone mapeados quando `enabled=true`; um destino `contact.*` por pergunta.

`GET /api/integrations/meta/forms/:formId/backfill-preview` → `{ available: number, since: string }` (90 dias).
`POST /api/integrations/meta/forms/:formId/backfill` → `{ jobStarted: true, available }`; processa em segundo plano.

`POST /api/integrations/meta/forms/:formId/test-lead` → `{ intakeId: string | null, leadgenId: string }` — cria lead
de teste na Meta (`POST /{form_id}/test_leads`); o webhook ou, após 20 s, a leitura direta processa.
`GET /api/integrations/meta/forms/:formId/test-lead/:leadgenId` →

```ts
type TestLeadProgress = {
  steps: Array<{ id: 'received' | 'read' | 'contact' | 'assigned'; status: 'pending' | 'ok' | 'error';
                 label: string; detail?: string }>;
  issue: { code: string; title: string; action: string; helpUrl?: string } | null;
  contactId: string | null; leadId: string | null;
};
```

`GET /api/integrations/meta/forms/:formId/intakes?limit=20` → últimos recebimentos
`{ id, leadgenId, submittedAt, status, source, isTest, matchedExisting, contactId, leadId, errorCode, issue }`.

### 5.3 Inbox

`GET /api/tickets/...` já devolve `channel` e `metadata`. Para os canais da Meta o web usa:

- `ticket.channel` ∈ {`MESSENGER`,`INSTAGRAM`} e `ticket.metadata.meta` (§4).
- `GET /api/integrations/meta/tickets/:ticketId/window` →
  `{ channel, state: 'OPEN' | 'HUMAN_AGENT' | 'CLOSED', standardWindowHours: 24 | 168, lastInboundAt, closesAt,
     humanAgentUntil, canSend: boolean, reason: string | null }`.
- Mensagem recebida de anúncio: `message.metadata.meta.referral = { source, type, adId, adTitle, photoUrl, videoUrl, postId, ref }`.
- Envio: o mesmo `POST /api/tickets/messages` (texto e mídia). Fora da janela → 409 `META_WINDOW_CLOSED` com a frase
  pronta; erro da Meta → 502 `META_SEND_FAILED` com `{ issue }`.

## 6. Processamento

**Webhook** (`POST /api/webhooks/meta`): confere `X-Hub-Signature-256` sobre o corpo bruto (`timingSafeEqual`);
assinatura ruim → 401. Explode o lote em eventos (`entry[].messaging[]`, `entry[].standby[]`, `entry[].changes[]`),
grava cada um em `meta_webhook_events` com `eventKey` (dedupe) e responde 200 em < 1 s. GET responde o desafio.

**Worker** (1 s): pega eventos por lease (`FOR UPDATE SKIP LOCKED`), em ordem de `occurredAt` por `assetId`;
resolve o tenant pelo `MetaAsset` (`kind` + `entry.id`); sem ativo → concluído e ignorado. Retry exponencial,
8 tentativas; depois `failedAt`.

**Mensagem recebida**: identidade (`ContactSocialIdentity`) → contato (novo: nome do perfil — `GET /{PSID}` ou
`GET /{IGSID}?fields=name,username,profile_pic` —, `source: CHAT`); ticket (§4) na fila do ativo; mensagem com
`externalId = mid` (dedupe), tipo pelo anexo, mídia baixada para o storage (URLs da Meta expiram); lead
(`source: SOCIAL_MEDIA`, ou `PAID_ADS` com referral); `lastInboundAt`; realtime igual ao WhatsApp. Eco (`is_echo`)
de resposta feita fora do LeadEngine (Meta Business Suite) entra como OUTBOUND sem despacho. `read`/`delivery`
atualizam status das mensagens enviadas. `standby` é registrado sem resposta automática. Respostas automáticas de
IA **não** rodam nesses canais nesta entrega.

**Envio**: `send-message.ts` despacha MESSENGER/INSTAGRAM pelo transporte da Meta
(`POST /{page-id}/messages`, `messaging_type: RESPONSE`, ou `MESSAGE_TAG`/`HUMAN_AGENT` na janela estendida).
Texto ≤ 2000 caracteres (Messenger) / 1000 bytes (Instagram); mídia por URL do nosso storage. Erro de token marca o
ativo DISCONNECTED.

**Lead Ads**: `leadgen` → `MetaLeadIntake` (PENDING) → `GET /{leadgen_id}?fields=id,created_time,field_data,ad_id,ad_name,adset_id,campaign_id,campaign_name,form_id,platform,is_organic,custom_disclaimer_responses`
→ aplica o mapeamento → contato (dedupe CPF › telefone › e-mail; telefone normalizado E.164 +55; CPF validado, inválido
gravado em `customFields.cpfInvalido`) → lead (`source: PAID_ADS`, ou `SOCIAL_MEDIA` se orgânico; `customFields.metaLeadAds`
com form/anúncio/campanha e respostas) → `LeadActivity` → dono (round-robin entre os usuários da fila / fixo / sem
dono; contato existente mantém dono) → consentimento (`recordConsent`: `ContactConsent` CONSENT/INBOUND, fonte
`meta_lead_ads:<formId>`, texto do formulário + caixas marcadas, `phoneHash`) → realtime `leads.updated`.
Formulário não habilitado: intake gravado e processado só quando o formulário for ligado (não perdemos nada).
Erro de permissão de leads → `LEADS_ACCESS_BLOCKED` no formulário e no ativo (NEEDS_ATTENTION).

**Saúde** (a cada 6h por ativo, e sob demanda): `GET /debug_token`, `GET /{page-id}/subscribed_apps` (re-assina se o
app sumiu da lista), Instagram com acesso às mensagens. Atualiza `status`/`statusCode`, emite `meta.asset.updated`
ao tenant.

**Reconciliação de leads** (a cada 3h): para cada formulário habilitado, `GET /{form_id}/leads` com
`time_created > lastLeadAt - 1h`, enfileira o que faltar.

## 7. Experiência (web)

**Canais** (`/channels`) vira hub com abas por URL: **WhatsApp** (`/channels`, atual), **Facebook e Instagram**
(`/channels/meta`), **Formulários de anúncio** (`/channels/lead-ads`). Faixa de alerta no topo quando algum ativo
pede atenção. Cada ativo: avatar, nome/@, selos Messenger/Instagram/Lead Ads, status, "última mensagem há X",
ações (Reconectar, Verificar agora, Fila, Desconectar).

**Conectar (mensagens)** — folha lateral em 4 passos:
1. *Antes de conectar*: o que você precisa (administrar a Página; Instagram profissional vinculado; "Permitir acesso
   às mensagens" com o caminho exato no app), o que vamos pedir em linguagem simples ("ver suas Páginas e ler e
   responder mensagens do Messenger e do Instagram. Não publicamos nada."), dica "marque todas as Páginas" e o botão
   **Continuar com o Facebook**.
2. *Aguardando a Meta*: pop-up aberto; "A janela não abriu? Abrir de novo" / "Continuar nesta aba".
3. *Escolha as contas*: Páginas com avatar e Instagram aninhado; checkboxes Messenger/Instagram; selos de
   disponibilidade; busca acima de 8 Páginas; "Não encontrou sua Página? Revisar acesso na Meta"; fila por Página.
4. *Teste*: "Mande uma mensagem para a Página agora…" com escuta ao vivo → "Recebemos! ✓", e resumo.

**Lead Ads** — exige Página conectada; botão "Liberar leads" faz o login de leads; tabela de formulários (nome,
status, leads em 90 dias, ligado); configurar formulário em folha com 4 seções: **Campos** (pergunta + amostra ×
destino, selos Automático/Sugerido/Revisar), **Distribuição** (fila, dono, etiquetas), **Consentimento** e
**Histórico** (importar 90 dias com contagem); **Enviar lead de teste** com etapas ao vivo.

**Inbox**: ícone do canal sobre o avatar e na lista; "via @conta"; cartão do anúncio fixado no topo da conversa;
indicador da janela no composer (verde > 2h, âmbar < 2h, vermelho < 30 min; "Só respostas manuais até 05/12";
bloqueado com explicação e atalho "Chamar no WhatsApp" quando o contato tem telefone); seletor de número do WhatsApp
escondido nesses canais; faixa "Instagram desconectado" para atendentes quando o ativo do ticket está DISCONNECTED.

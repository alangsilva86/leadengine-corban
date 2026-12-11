# Voximplant Kit (Vox): campanhas de ligação, roteiros e estatísticas

Tela: **Canais → Voximplant** (`/channels/vox`), para ADMIN e SUPERVISOR. Toda escrita na Vox é só de ADMIN.
Código: `apps/api/src/services/integrations/voximplant/**`, `apps/api/src/routes/integrations/voximplant.ts`,
`apps/web/src/features/voximplant/**`.

A referência HTTP da Kit não é pública em texto; os formatos abaixo foram confirmados contra a conta real
(`kitapi-br.voximplant.com`) em 2026-12-11. Tudo vai por `POST https://<host>/api/<v>/<método>?domain=<conta>`
com `access_token` no corpo (form-urlencoded, ou multipart para arquivos).

## 1. O que a Vox oferece (e o que usamos)

| Assunto | Método (versão) | Observação |
|---|---|---|
| Conta, saldo, linhas | `account/getAccountInfo` (v3) | `domain.max_lines_count`, `domain.available_lines_count` |
| Campanhas atuais (discador) | `campaigns/search`, `create`, `start`, `schedule`, `pause`, `resume`, `stop`, `delete` (v3) | Campanha nova sempre nasce aqui |
| Contatos da campanha | `campaigns/uploadContacts` (multipart `file`, `id`), `getMatchData`, `setMatchedProperties`, `publishList` (v3) | Ver seção 3 |
| Campanhas legadas | `outbound/searchCampaigns` (v2), `outbound/pauseCampaign` (v3), `outbound/resumeCampaign` (v2) | Só listar, pausar e retomar; não criamos legadas |
| Roteiros | `scenario/searchScenarios`, `getScenarioDraft`, `saveScenarioDraft`, `publishDraft`, `copyToFolder`, `checkScenarioInUse` (v3) | Ver seção 2 |
| Números | `phone/searchNumbers` (v3) | `id`, `phone_number`, `can_be_used` |
| Histórico | `history/searchCalls` (v4) | 50 por página, cursor; datas em UTC |

**Linhas: os dois modelos contam diferente** (visto no código do painel da Kit e na conta real em 11/12/2026):

- **Discador novo (v3, `campaigns/*`)**: só cria com linha em `available_lines_count`; com 0 recusa até rascunho
  (`code 614`, "Exceeded the maximum number of lines"). Nesta conta o contador fica em 0 mesmo com todas as campanhas
  concluídas: todas as campanhas antigas são `permanent=true` (o painel antigo sempre cria assim), e a soma das linhas
  delas (147) passa do total da conta (5).
- **Modelo antigo (`outbound/*`)**: o formulário limita `max_lines` só por `max_lines_count` (o total da conta) e a
  API cria com `available_lines_count = 0`. É o que a conta usa (todas as campanhas são desse modelo), e é onde o
  LeadEngine cria.

## 2. Roteiros (cenários)

Um roteiro é um grafo JointJS em `json_full` (`{ cells: [...] }`): blocos `smartcalls.*` e ligações
`standard.Link` (`source.id/port` → `target.id/port`). Edição:

1. `getScenarioDraft { scenario_id }` → `{ id: <versão do rascunho>, json_full, is_different, public_version_id }`
2. `saveScenarioDraft { scenario_id, version_id: <versão do rascunho>, json_full }`
3. `publishDraft { scenario_id, version_id }` → `{ new_draft_id, published_date }` (a versão salva vira a pública)

Publicar muda na hora as campanhas que usam o roteiro (`checkScenarioInUse { id }` → `true/false`).
Duplicar: `copyToFolder { scenario_id, title }` (v3). Apagar: `scenario/deleteScenario { scenario_id }` (**v2**; em
v3 responde 404). A busca `searchScenarios` sem `scenario_type` traz todos (1 = de ligação, 2 = de canais).

O LeadEngine **não redesenha o fluxo**: mostra o roteiro como uma lista de passos e deixa editar só o conteúdo.

| Bloco | Passo na tela | Campos editáveis |
|---|---|---|
| `CallPSTN` | Ligação | `dialingTime` (segundos tocando), `vmd` (detectar caixa postal) |
| `IVRASR` | Pergunta | `ttsText` (fala), `error_ttsText` (fala quando não entende), respostas: `ports[].asr_text` (frases aceitas por saída) |
| `TTSPlayer` | Fala | `ttsText` |
| `HTTPRequest` com corpo JSON `{ to, text, ... }` | Mensagem de WhatsApp | só `text` dentro do corpo; o resto do corpo, a URL e os cabeçalhos nunca saem da API |
| demais (`DataEditMultiple`, `CallRecord`, `SuccessAttempt`, `CallEnd`, …) | informativo | nenhum |

Corpo de WhatsApp que não é JSON válido aparece com aviso ("a mensagem não é enviada"); salvar um texto novo
reescreve o corpo como JSON válido preservando as outras chaves que puderem ser lidas.

### Voz

Cada bloco que fala (`IVRASR`, `IVR`, `TTSPlayer`) guarda a sua voz: `ttsLanguage = VoiceList.<Provedor>`,
`ttsVoice = <nome do catálogo>` e as mesmas chaves com `error_` para a fala de repetição. Na ElevenLabs também
`ttsModel`, `stability`, `similarityBoost` e `styleExaggeration` (0–100). O catálogo vem de
`helper/getTtsVoice` (v3): `{ "VoiceList.ElevenLabs": ["pt_BR_Conrado_<id>", …], "VoiceList.Microsoft":
["Neural.pt_BR_AntonioNeural", …], … }`; as vozes neurais levam o prefixo `Neural.` no próprio valor (é assim que o
editor da Kit grava). A API da Kit não tem prévia de áudio: para ouvir, só o editor da Vox ou uma ligação de teste.

O LeadEngine escolhe **uma voz para o roteiro todo** (`services/integrations/voximplant/voices.ts`): lista só pt-BR,
recomendadas primeiro (ElevenLabs Rener, Conrado e Scheila; Microsoft Antonio e Francisca), com preço por milhão de
caracteres. Modelos da ElevenLabs: Flash v2.5 (recomendado), Multilingual v2 (o dobro do preço) e Turbo v2.5
(descontinuado pela ElevenLabs; o Flash tem a mesma qualidade). Ajustes recomendados: estabilidade 60, fidelidade 75,
estilo 10. Trocar para outro provedor não apaga os ajustes da ElevenLabs do bloco (o editor da Kit também não), só
deixam de valer. Testado na conta real em uma cópia do roteiro (salvar, reler, publicar, apagar).

## 3. Criar campanha

Modelo antigo (`outbound`, v2), na ordem do painel da Kit. Se um passo antes de iniciar falha, a campanha criada é
apagada (`outbound/deleteCampaign { id }`); se falha o início, ela fica como rascunho. A resposta de erro diz o passo
(`details.step`) e o id (`details.campaignId`).

1. `outbound/createCampaign` (form-urlencoded): `title`, `permanent=1`, `scenario_id`, `phone_number_id`,
   `max_lines` (≤ total da conta), `max_attempts` (tentativas por contato), `interval` (minutos entre tentativas),
   `time_start`/`time_end` (`HH:MM:SS`), `region_enabled=0` e, só quando agendada, `date_start` (`yyyy-MM-dd HH:mm:ss`).
   Sem `date_start` a campanha roda assim que iniciada, até acabar a lista. Volta `status: draft`.
2. `outbound/uploadCallList` (multipart: `file`, `type=1`, `campaign_id`) → `result.id` = lista. **Só aceita .xls/.xlsx**
   ("Only files with these extensions are allowed: xls, xlsx."); a API gera o XLSX sem dependência (`xlsx.ts`), com todas
   as células como texto.
3. `outbound/getMatchData { campaign_list_id }` → `data` (linhas do arquivo, a primeira é o cabeçalho) e `json` (as chaves
   que o roteiro aceita, com `phone` e `UTC`). Enquanto processa o arquivo responde `code 453`: espera 5 s e repete.
4. `outbound/setMatchedProperties { hide_header: 0, campaign_list_id, properties }`, `properties` = JSON com uma entrada por
   coluna `{ key, value: <índice>, fromXLS: true, label: "", skip }` (`key` = `phone` ou variável do roteiro; coluna que o
   roteiro não usa vai com `skip: true` e a resposta lista em `skippedVariables`), mais
   `{ key: "UTC", value: "America/Sao_Paulo", fromXLS: false }`.
5. `outbound/initPreparationProcess { campaign_list_id }` → `{ campaign, status_data: { status, errors: [{ code, message, level }] } }`:
   o preparo que o painel faz antes de iniciar. Confere a campanha e **liga a lista a ela** (`call_list_id`); não disca.
   Com erro em `status_data.errors` a lista não é ligada e a Vox recusa iniciar. Visto na conta real (11/12):
   `781 Phone number without redirection` ("a campanha tem um número sem transferência"): o número que liga precisa
   ter, na Kit, um roteiro ou número de transferência para quem liga de volta. Em rascunho o LeadEngine só prepara e
   devolve os problemas como avisos.
6. `outbound/startCampaign { id }`, quando "iniciar agora" ou "agendar" (com `date_start` no futuro, ela espera a data).
   Iniciar um rascunho pela lista de campanhas faz `getMainList { campaign_id }` → preparo → `startCampaign`.

Recusa da Vox sem tradução aparece com o texto dela (`A Vox não aceitou a operação: <motivo> (código N)`), e a falha
na criação fica no log `integrations.voximplant.campaign.create_failed` com `step`, `voxCode` e `voxMessage`.
   Rascunho para aqui. Na lista de campanhas, um rascunho antigo tem a ação "iniciar" (só rascunho: campanha concluída
   nunca é reiniciada pelo LeadEngine).

**Horário e fuso.** A janela `time_start`–`time_end` vale no horário local de cada contato, calculado pela coluna `UTC` da
lista (texto do próprio painel: "The system uses local time of each callee… When disabled, the campaign calls customers
24/7"). Por isso todo contato vai com `UTC = America/Sao_Paulo`. O fuso da campanha vem do perfil do usuário dono do
token (o usuário de API da conta está em `UTC`; as campanhas feitas no painel ficam em `America/Sao_Paulo`): ele só muda
a leitura de `date_start` e a exibição das estatísticas. Parâmetros `timezone`/`utc`/`time_zone` no create são ignorados;
a API reenvia `date_start` no fuso devolvido pela Vox quando ele não é UTC.

Testado na conta real (rascunhos #3903–#3905, apagados): passos 1 a 4 e a ação "iniciar" aparecendo para o rascunho.
**Não testado** (discaria): o passo 6 e o formato da resposta de `startCampaign`. O passo 5 foi testado (só prepara).

O discador novo (v3) continua documentado abaixo para quando a conta tiver linhas livres nele: `campaigns/create` →
`uploadContacts` → `getMatchData` → `setMatchedProperties` → `start`/`schedule` → `publishList` (é a publicação que põe os
contatos para discar; ao iniciar um rascunho v3 pela lista, o LeadEngine publica as listas em rascunho).

### Contatos

* **Planilha**: o navegador lê CSV/XLSX, o usuário diz qual coluna é o telefone e quais viram variáveis.
* **Leads do LeadEngine**: filtro por etapa do lead, tag e convênio. Variáveis: `first_name`, `nome`, `phone`,
  `convenio`, `matricula`, `saque` (margem disponível do cartão benefício – saque, em R$), `margem` (empréstimo) e
  `saque_extenso` / `margem_extenso`.

**Valor por extenso** (`extenso.ts`): a voz sintética lê "R$ 3.317,30" de jeitos diferentes conforme o provedor; no
roteiro, use `{{saque_extenso}}` ("três mil trezentos e dezessete reais e trinta centavos"). Na planilha, toda coluna
em que cada célula preenchida é dinheiro ("R$ 1.234,56", "1.234,56"; número simples só se o nome da variável diz que é
dinheiro, como `saque`, `margem`, `valor`) ganha a coluna `<nome>_extenso`. Essas colunas criadas pelo LeadEngine não
geram o aviso de "o roteiro não usa" quando o roteiro não as usa.

Nas duas origens a API retira, e conta por motivo: telefone inválido, telefone repetido, lista de supressão
(opt-out, Não Me Perturbe, listas estaduais, manual) e, só para leads do CRM, contato bloqueado ou falecido, dado do
Margens vencido, sem base legal (consentimento para o telefone ou legítimo interesse ligado no tenant) e beneficiário do
INSS sem autorização direta ou dentro de 180 dias da concessão (mesmas regras de `docs/outreach-guardrails.md`).

## 4. API do LeadEngine (`/api/integrations/voximplant`)

Todas recebem `revision` (da conexão) e respondem `409 VOX_CONNECTION_CHANGED` se a conta foi trocada.

| Rota | Papel | Resposta |
|---|---|---|
| `GET /resources?revision` | ADMIN, SUPERVISOR | `{ lines: { max, available }, phoneNumbers: [{ id, number, label }], scenarios: [{ id, title, publishedAt, hasDraft }] }` |
| `GET /scenarios/:id?revision` | ADMIN, SUPERVISOR | `ScenarioView` (abaixo) |
| `GET /voices?revision` | ADMIN, SUPERVISOR | `{ voices: [{ provider, value, name, gender, recommended, pricePerMillion }], models, defaults }` |
| `PUT /scenarios/:id/draft` | ADMIN | corpo `{ revision, draftVersionId, changes?: [{ stepId, field, value }], voice?: { provider, voice, model?, stability?, similarity?, style? } }` → `ScenarioView` |
| `POST /scenarios/:id/publish` | ADMIN | corpo `{ revision, draftVersionId }` → `ScenarioView` |
| `POST /scenarios/:id/duplicate` | ADMIN | corpo `{ revision, title }` → `{ id }` |
| `POST /audience/preview` | ADMIN | corpo `{ revision, source }` → `AudiencePreview` |
| `POST /campaigns` | ADMIN | corpo `CampaignDraft` → `{ campaign: { id, status }, audience: AudiencePreview["counts"] }` |

```ts
type ScenarioView = {
  id: number; title: string; draftVersionId: number; hasUnpublishedChanges: boolean; inUse: boolean;
  publishedAt: string | null; variables: string[];            // {{variáveis}} usadas nos textos
  voice: { provider: string | null; voice: string | null; model: string | null; stability: number | null;
           similarity: number | null; style: number | null; mixed: boolean; blocks: number };  // mixed: falas com vozes diferentes
  steps: Array<{
    id: string; kind: 'call' | 'question' | 'speech' | 'whatsapp' | 'data' | 'end' | 'other'; label: string;
    fields: Record<string, unknown>;   // call: { dialSeconds, voicemailDetection }; question: { text, retryText, answers: [{ id, label, phrases }] }
                                       // speech: { text }; whatsapp: { text, destination, valid }; data: { assignments: [{ variable, value }] }
    next: Array<{ label: string; to: string }>;                // saídas do passo, para desenhar a sequência
    warning?: string;
  }>;
};
// field em changes: 'text' | 'retryText' | 'dialSeconds' | 'voicemailDetection' | `answers.<id>.phrases`
type AudienceSource =
  | { type: 'rows'; phoneColumn: string; variables: Array<{ column: string; name: string }>; rows: Array<Record<string, string>> }
  | { type: 'crm'; stages?: string[]; tags?: string[]; convenios?: string[] };
type AudiencePreview = {
  counts: { total: number; eligible: number; excluded: Record<string, number> };
  variables: string[]; sample: Array<Record<string, string>>;   // até 5 linhas, telefone mascarado
};
type CampaignDraft = {
  revision: string; title: string; scenarioId: number; phoneNumberId: number; maxLines: number;
  workingTime: { start: 'HH:MM'; end: 'HH:MM' }; attempts: { max: 1 | 2 | 3 | 4 | 5; intervalMinutes: number };
  launch: { mode: 'draft' | 'now' | 'schedule'; at?: string }; source: AudienceSource;
};
```

Limites: até 20.000 linhas por campanha; textos de fala até 2.000 caracteres; mensagem de WhatsApp até 4.000.

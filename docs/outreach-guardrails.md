# Proteções de prospecção pelo WhatsApp (outreach guardrails)

Este documento explica **todas** as regras que a API aplica antes de enviar uma mensagem pelo WhatsApp, os valores
padrão, o porquê de cada uma (plataforma e legislação) e o risco que continua existindo mesmo com elas.

> **Base legal validada.** A abordagem ativa por WhatsApp dos leads que chegam do Margens, com base no legítimo
> interesse, está validada por parecer jurídico da empresa e é ligada por tenant, com a referência desse parecer
> (seção 3.0.1). O restante do mapeamento entre regras e normas (horário, frequência, INSS, CMN, listas estaduais) foi
> feito pela equipe a partir de pesquisa.

Código: `apps/api/src/services/outreach/` (motor em `policy.ts`), chamado no ponto único de despacho
`apps/api/src/services/tickets/messaging/send-message.ts`. Isso cobre **todas** as rotas de envio
(`/api/tickets/:id/messages`, `/api/contacts/:id/messages`, `/api/tickets/messages`, envio ad-hoc por instância),
a resposta automática da IA e os envios em lote.

## 1. O que muda e o que não muda

* **Padrão = como antes.** Com `tenants.settings.outreach.enabled` ausente ou `false`, a API continua só permitindo
  **respostas** a quem escreveu nas últimas 24 h. Mensagens iniciadas pela empresa são recusadas com
  `OUTREACH_DISABLED` (HTTP 409) e a mesma mensagem de antes ("A janela de atendimento do WhatsApp está fechada.").
* **Valem sempre, mesmo desligado:** opt-out/lista de supressão e bloqueios totais do número (banimento, bloqueio).
* **Fora de escopo, por decisão:** variação artificial de texto (spintax), rodízio de números/IP, falsificação de
  aparelho, "aquecimento" com conversas falsas, simulação de "digitando…" e reenvio depois de um erro 463. São práticas
  de evasão que a própria política do WhatsApp proíbe e que agravam o risco de banimento.

## 2. Tipos de envio

| Tipo | Definição | O que se aplica |
|---|---|---|
| **Resposta** | O contato mandou mensagem (INBOUND) no **mesmo ticket e na mesma instância** nas últimas 24 h | Só: bloqueio total do número; contato bloqueado (`isBlocked`); opt-out **posterior** à mensagem recebida |
| **Primeiro contato** | Iniciado pela empresa; o contato nunca escreveu nesta instância, ou a última mensagem dele aqui tem mais de 90 dias | Checagens 1 a 12 |
| **Reengajamento** | Iniciado pela empresa; o contato escreveu nesta instância nos últimos 90 dias, mas não nas últimas 24 h | Checagens 1, 2, 5, 6 e 7 |

Depois de um reset de credenciais ou troca de chip (seção 7), só contam as mensagens recebidas pelo número **atual**
(desde `numberSince`): quem só escreveu para o número anterior volta a ser primeiro contato.

Ecos do provedor (mensagens enviadas pelo próprio celular, `fromMe`) e mensagens recebidas são gravadas, nunca
despachadas: não passam pela política e não contam como envio da empresa.

## 3. Checagens (na ordem; a primeira falha vence)

Toda recusa grava um evento `BLOCKED` em `outreach_events` com o código, o tipo de envio e a fase.
Erros: `{ success:false, error:{ code, message, details } }`. Nenhum código começa com `INSTANCE_`/`BROKER_` e
nenhum é repetido automaticamente pelo web.

O webhook autenticado da Kitvox aceita a autorização mantida pela URA para o telefone daquele disparo na checagem 3.
A trilha do primeiro contato registra `KITVOX_AUTHORIZATION`, o ID da credencial e a chave derivada do evento.
O aceite direto exigido na checagem 4 usa o registro de consentimento do contato.

Para um número confirmado como já existente, a operação pode liberar a checagem 9 com um evento
`SETTINGS_CHANGED` de código `NUMBER_AGE_APPROVED`. A auditoria associa a liberação à instância, ao hash do
telefone e à data da conexão vigente. A data real de conexão continua determinando o orçamento de início.

| # | Checagem | Código (HTTP) | `details` | Fundamento |
|---|---|---|---|---|
| 0 | Contato vindo do Margens com o prazo de uso vencido (`contact_vinculos.contactsExpiresAt`): o vencimento é aplicado na hora e, se o telefone principal foi removido, o envio é recusado | `CONTACT_DATA_EXPIRED` (409) | `reason: MARGENS_CONTACT_EXPIRED` | Contrato com o Margens (o dado cadastral tem prazo); LGPD art. 15 e 16 (término do tratamento) |
| 1 | Outreach ativo no tenant | `OUTREACH_DISABLED` (409) | — | Decisão de produto: padrão seguro |
| 2 | Telefone na lista de supressão (qualquer motivo) ou contato bloqueado | `CONTACT_OPTED_OUT` (409) para OPT_OUT; `CONTACT_SUPPRESSED` (409) nos demais | OPT_OUT: `reason: OPT_OUT`, `optedOutAt`; demais: `reason` (motivo da lista ou `CONTACT_BLOCKED`) | LGPD art. 18 (oposição/revogação) e art. 8º § 5º; política do WhatsApp (respeitar pedidos de saída); Não Me Perturbe e listas estaduais |
| 3 | Só primeiro contato: base legal para o **telefone principal atual** — consentimento ativo com `legalBasis=CONSENT`, origem, data e texto (ver 3.0); **ou**, sem consentimento, o registro de legítimo interesse que a integração com o Margens gravou para esse telefone, com a configuração `legalBasis.legitimateInterest` ligada no tenant (ver 3.0.1) | `MISSING_LEGAL_BASIS` (422) | `required[]`, `legitimateInterestEnabled`; `reason`: `LEGITIMATE_INTEREST_DISABLED` (o lead tem registro de legítimo interesse, mas a configuração está desligada — a mensagem orienta a pedir a um administrador), `CONSENT_FOR_ANOTHER_PHONE` + `consentPhoneLast4` (aceite válido para OUTRO número) ou `LEGITIMATE_INTEREST_FOR_ANOTHER_PHONE` + `legitimateInterestPhoneLast4` | Consentimento: LGPD art. 7º, I, e art. 8º (consentimento comprovável; ônus da prova do controlador, § 2º); política do WhatsApp (opt-in antes de iniciar conversa). Legítimo interesse: LGPD art. 7º, IX, para leads do Margens, validado por parecer jurídico da empresa |
| 4 | Só primeiro contato, beneficiário do INSS: DDB informada, hoje ≥ DDB + 180 dias, consentimento `sourceType=DIRECT` — **o legítimo interesse não basta** | `INSS_CONTACT_RESTRICTED` (422) | `reason` (`MISSING_BENEFIT_GRANT_DATE`, `WITHIN_180_DAYS_OF_GRANT`, `CONSENT_NOT_DIRECT`), `allowedFrom` (180 dias), `sourceType` (consentimento não direto), `legalBasis` (a base que passou na checagem 3) | IN PRES/INSS 138/2022, art. 35, II e VII (vedações de oferta ativa nos 180 dias da concessão e exigência de iniciativa/autorização do próprio beneficiário) |
| 5 | Horário de contato no fuso do contato (senão do tenant): seg–sex 09:00–18:00, sáb 09:00–13:00; fechado domingo, feriados nacionais (inclusive Carnaval seg/ter, Sexta-feira Santa e Corpus Christi) e datas extras do tenant | `OUTSIDE_CONTACT_HOURS` (409) | `nextWindowAt`, `timeZone`, `closedReason` | CDC art. 54-C, IV (vedação de assédio/pressão); Lei SP 17.832/2023, arts. 127–128 (restrições a ofertas por telemarketing/contato ativo); boa prática do setor |
| 6 | Frequência por contato: 1 sem resposta → o único lembrete só 72 h depois; 2 sem resposta → pausa de 90 dias contados da última | `CONTACT_FOLLOW_UP_TOO_SOON` (429) / `CONTACT_COOLDOWN` (409) | `retryAt`, `unanswered`, `followUpHours` (intervalo efetivo do tenant) / `until`, `unanswered` | CDC art. 54-C, IV; mensagens repetidas sem resposta são a principal causa de denúncias e bloqueios |
| 7 | Bloqueio total do número: banimento temporário (402), bloqueio (403) ou banimento (406) — **vale também para respostas** | `NUMBER_RESTRICTED` (423) | `reason` (`TEMPORARILY_BANNED`/`LOCKED`/`BANNED`), `until`, `hardStop:true` | Termos do WhatsApp: insistir com número banido agrava a sanção |
| 8 | Só primeiro contato: pausa do número — restrição de contato ativa (timelock) até `fim + 24 h`; ack 463 sem dados do timelock → 24 h; cota de conversas novas `SECOND_WARNING`/`CAPPED` → até o fim do ciclo; pausas de saúde (abaixo) | `NUMBER_RESTRICTED` (423) | `reason`, `until` (`null` = sem previsão) | Respeitar os avisos do próprio WhatsApp |
| 9 | Só primeiro contato: número conectado há menos de 72 h | `NUMBER_TOO_NEW` (409) | `until`, `firstConnectedAt` | Números novos que iniciam conversas são o perfil de maior risco |
| 10 | Só primeiro contato: orçamento diário do número (dia no fuso do tenant) | `OUTREACH_DAILY_CAP_REACHED` (429) | `limit`, `used`, `resetAt`, `factors[]` | Volume frio é o gatilho mais citado de restrição |
| 10b | Só primeiro contato: teto diário do **tenant**, somando todos os números (dia no fuso do tenant) | `OUTREACH_TENANT_DAILY_CAP_REACHED` (429) | `limit`, `used`, `resetAt` | Vários números não podem multiplicar o volume frio da mesma empresa |
| 11 | Só primeiro contato: ≥ 90 s desde o primeiro contato anterior do mesmo número | `OUTREACH_PACING` (429) | `retryAt` | Evitar padrão de envio em massa |
| 12 | Só primeiro contato: sem links, sem mídia/anexos, com o nome da empresa (`identity.companyName`) e a palavra `SAIR` | `FIRST_MESSAGE_NONCOMPLIANT` (422) | `missing[]` (`COMPANY_NAME`, `SAIR_INSTRUCTION`, `NO_URL`, `NO_MEDIA`) | Res. CMN 4.935/2021, arts. 14–15 (identificação do correspondente e da instituição contratante); LGPD art. 18 e política do WhatsApp (forma fácil de sair) |

`OUTREACH_IDENTITY_REQUIRED` (400, `details.missing[]`: `companyName`, `cnpj`, `partnerBank`) é devolvido por
`PUT /api/outreach/settings` ao ativar sem nome da empresa, CNPJ e banco parceiro.

O `CONTACT_OPTED_OUT` (409) também é a resposta de `POST /api/contacts/:contactId/consents` quando a reversão do
opt-out não é aceita (seção 5), com `details.reason` `OPT_OUT_REVERSAL_NOT_ACKNOWLEDGED` (+ `requiredField`) ou
`CONSENT_PREDATES_OPT_OUT`, e `optedOutAt`.

### 3.0 O aceite vale para um telefone (checagem 3) e o vencimento do contato (checagem 0)

**O consentimento é dado para um número, não para o contato.** `contact_consents` guarda, em `phoneHash` e
`phoneLast4`, o telefone para o qual o aceite foi dado — o mesmo sha256 dos dígitos E.164 da lista de supressão,
nunca o número. A checagem 3 lê os consentimentos ativos do contato numa única consulta e só aceita:

* o consentimento **com telefone registrado** quando esse telefone é o **telefone principal atual** do contato (é para
  o principal que o envio sai);
* o consentimento **sem telefone registrado** (gravado antes desta regra), que mantém o comportamento anterior e vale
  para o contato. Não há backfill: não dá para saber, depois, para qual número aquele aceite foi dado.

Consequência: trocar o telefone principal — pelo CRM, ou porque o contato de um vínculo do Margens venceu e outro
número assumiu — **não leva o aceite junto**. O consentimento não é revogado (se o número voltar a ser o principal,
volta a valer); o primeiro contato para o número novo é recusado com `MISSING_LEGAL_BASIS` e
`reason: CONSENT_FOR_ANOTHER_PHONE` até haver um aceite para ele. Quem grava o telefone:

* `POST /api/contacts/:contactId/consents` (tela): o telefone principal do momento. Contato sem telefone principal
  válido não recebe consentimento com base `CONSENT` (400, `details.reason: CONTACT_PHONE_REQUIRED`) — um aceite
  sem número valeria para qualquer telefone que o contato viesse a ter;
* a declaração de consentimento do Margens (`vinculo.handoff`): o `phoneE164` declarado, que já precisava ser o
  principal.

`GET /api/contacts/:contactId/consents` devolve, por item, `phoneLast4`, `validForCurrentPhone` e
`validForFirstContact` (já considerando o telefone), além de `consentForAnotherPhone` e `primaryPhoneLast4`.

### 3.0.1 Legítimo interesse dos leads do Margens (checagem 3)

**O que é.** O lead que chega do Margens pode receber o primeiro contato sem aceite registrado, com base no legítimo
interesse (LGPD art. 7º, IX). Essa base legal está validada por parecer jurídico da empresa e é **ligada por tenant**,
com a referência do parecer. Padrão: **desligada** (inclusive para quem já usa a integração).

**Como liga.** Só o ADMIN, em Configurações › Proteção do WhatsApp › *Base legal da abordagem*, ou pela própria API:

```http
PUT /api/outreach/settings
Content-Type: application/json

{ "legalBasis": { "legitimateInterest": { "enabled": true, "reference": "<referência do parecer jurídico>" } } }
```

`reference` é obrigatória para ligar (até 300 caracteres; sem ela, 400 `VALIDATION_ERROR` com
`details.reason: LEGAL_OPINION_REFERENCE_REQUIRED`). Quem e quando ligou/desligou são gravados pelo servidor em
`tenants.settings.outreach.legalBasis.legitimateInterest` (`enabledAt`/`enabledById`, `disabledAt`/`disabledById`;
nunca vêm do corpo) e cada mudança (ligar, desligar, trocar a referência) grava um evento `SETTINGS_CHANGED` em
`outreach_events` (`code` `LEGITIMATE_INTEREST_ENABLED`/`_DISABLED`/`_REFERENCE_CHANGED`; `details`: id do usuário,
data, referência nova e anterior — nenhum dado pessoal). Desligar é o mesmo corpo com `"enabled": false`.

**O registro.** Ao aplicar `vinculo.handoff` e `vinculo.contacts_updated` (com contatos), a integração grava, para cada
telefone do evento que ficou no contato, pode receber mensagem (não é Não Me Perturbe e a fonte não disse que não tem
WhatsApp) e não está suprimido, um `contact_consents` com `legalBasis=LEGITIMATE_INTEREST`, `sourceType=PARTNER`,
`phoneHash`/`phoneLast4` do telefone, `collectedAt` = data da leitura da margem, `consentVersion =
margens:legitimate-interest:v1` e `recordedById` nulo (`services/integrations/margens/legitimate-interest.ts`). A
proveniência fica em `source`/`consentText`, sem dado pessoal: vínculo externo, convênio, data da leitura da margem,
fonte e data do contato, evento e a referência do parecer vigente no tenant (quando ligado). O registro é gravado
**sempre** (documenta a origem); quem decide se ele vale é a política. É idempotente: um registro ativo por contato +
telefone + origem. Não é criado para contato bloqueado ou com óbito, vínculo com `DO_NOT_CONTACT`, nem para quem já
pediu para sair (evento `OPT_OUT_RECEIVED` do contato, registro revogado, ou opt-out/denúncia em qualquer telefone do
contato). Este caminho **nunca** grava `CONSENT`: a declaração do operador continua sendo o único caminho para o aceite.

**Na política.** Sem consentimento válido, a checagem 3 passa quando a configuração está ligada **e** o contato tem um
registro desses não revogado para o **telefone principal atual** (mesma regra de telefone do consentimento, sem a
exceção dos registros antigos sem telefone). Registro de legítimo interesse feito à mão pela rota de consentimentos não
conta. Todas as outras checagens continuam iguais e na mesma ordem — supressão/opt-out/Não Me Perturbe/óbito, INSS
(continua exigindo consentimento `DIRECT`), horário, frequência, orçamentos do número e do tenant, pausas e conteúdo
com a identificação da empresa e o SAIR. O `FIRST_CONTACT_SENT` guarda em `details` qual base liberou o envio
(`legalBasis`: `CONSENT` ou `LEGITIMATE_INTEREST`), o id do registro (`legalBasisRecordId`) e, no legítimo interesse,
a referência do parecer (`legalOpinionReference`).

**Revogação.** Opt-out (SAIR pelo WhatsApp, `POST /api/outreach/suppressions` com `OPT_OUT`), denúncia (`COMPLAINT`
pela mesma rota) e `vinculo.suppressed` (`DO_NOT_CONTACT` e óbito) revogam todos os registros de base legal do contato
ou do número — consentimento e legítimo interesse.

`GET /api/contacts/:contactId/consents` devolve o registro com `legalBasis: LEGITIMATE_INTEREST` e
`margensLegitimateInterest: true`, além de `legitimateInterestEnabled`, `activeLegitimateInterestId` e
`firstContactAllowedByLegitimateInterest`. Na tela "Nova conversa", o lead nessas condições aparece como
"Legítimo interesse (Margens)" e não pede o aceite.

**Vencimento do contato vindo do Margens.** O Margens informa até quando o telefone e o e-mail que ele forneceu
podem ser usados (`contactsExpiresAt`). Passada a data, o LeadEngine aplica o vencimento por conta própria: o que veio
do Margens e **nunca teve conversa** é removido do contato (telefone com conversa, telefone posto pelo CRM e o que
outro vínculo ainda vigente fornece ficam). Dois caminhos, o mesmo código
(`services/integrations/margens/contact-expiry.ts`):

* **na política de envio** (checagem 0), antes de toda mensagem iniciada pela empresa: é a garantia de que nada sai
  para um telefone vencido, mesmo que a rotina ainda não tenha passado. Custa uma leitura de vínculos por avaliação
  quando não há nada vencido. Respostas dentro da janela de 24 h não passam por ela (telefone com conversa não vence);
* **numa rotina periódica** dentro do processo da API (`startContactExpiryWorker`, ligada em `server.ts` como a fila
  de entrada do WhatsApp): a cada 15 minutos (`MARGENS_CONTACT_EXPIRY_INTERVAL_MS`, mínimo 1 minuto) varre até 100
  vínculos vencidos de todos os tenants, para o dado não ficar guardado além do prazo. Cada vínculo é aplicado na
  sua transação, sob o advisory lock por tenant da ingestão de eventos — várias réplicas da API não aplicam duas
  vezes. Não há worker nem cron à parte para subir.

### 3.1 Orçamento diário (checagem 10)

1. **Rampa:** `20 + 10 × semanas completas desde a primeira conexão`, teto **80** (o tenant pode reduzir).
2. **Cota do WhatsApp:** se o broker informa a cota de conversas novas, no máximo
   `floor(0,8 × (total − usado) / dias restantes no ciclo)`.
3. **`capStatus = FIRST_WARNING`:** metade.
4. **Saúde** (só com ≥ 20 primeiros contatos na janela):
   * taxa de resposta em 7 dias < 10% → metade; **< 5% → pausa de primeiros contatos por 7 dias**;
   * "possível bloqueio": entre os últimos 50 primeiros contatos com mais de 48 h, mais de 5% sem DELIVERED/READ →
     **pausa de 24 h**.
   Depois de uma pausa de saúde a amostra recomeça (só conta o que foi enviado depois dela).
5. **Depois que uma restrição termina:** metade por 7 dias.
6. `metadata.outreach.budgetOverride` (por número) só reduz.

As reduções se acumulam (cada uma divide por 2) — conservador quando vários sinais de risco aparecem juntos.
Contagens usam `outreach_events` (índice por tenant/instância/tipo/data), nunca varreduras em `messages`.

### 3.1.1 Teto diário do tenant (checagem 10b)

O orçamento da checagem 10 é **por número**; sem mais nada, três números maduros somariam 240 primeiros contatos por
dia. O teto do tenant fecha essa conta: no máximo `limits.tenantDailyCap` primeiros contatos por dia **somando todas as
instâncias** — padrão **80**, e, como os demais limites, só o ADMIN altera (`PUT /api/outreach/settings`) e só para
baixo. Conta os `FIRST_CONTACT_SENT` do dia (inclusive os de resultado incerto), no fuso do tenant; respostas e
reengajamentos não entram. O número que esbarra no teto recebe `OUTREACH_TENANT_DAILY_CAP_REACHED`, com evento
`BLOCKED` próprio — não se confunde com `OUTREACH_DAILY_CAP_REACHED`, que continua sendo o limite do número e é
checado antes.

### 3.2 Concorrência

A reserva da vez de um primeiro contato (ritmo + orçamento) acontece **imediatamente antes** da chamada ao transporte,
numa transação com `pg_advisory_xact_lock` por instância, gravando `metadata.outreach.lastFirstContactAt`. Dois envios
simultâneos pelo mesmo número: só um passa; o outro recebe `OUTREACH_PACING`. Como o ritmo serializa os primeiros
contatos, o orçamento também não estoura por corrida.

O teto do tenant é reservado no mesmo ponto: dentro da mesma transação, depois do lock da instância, entra um segundo
`pg_advisory_xact_lock` **por tenant** (sempre nessa ordem). Entre números diferentes não há ritmo para serializar, então
a conta soma, além do que já saiu hoje, as vezes reservadas por outros números cujo envio ainda está no transporte
(`lastFirstContactAt` de hoje, com menos de 5 min e sem `FIRST_CONTACT_SENT` posterior). Dois números disputando a última
vaga do dia: só um passa; o outro recebe `OUTREACH_TENANT_DAILY_CAP_REACHED`. Se o envio que reservou falhar de vez, a
vaga volta em até 5 min.

### 3.3 Eventos de envio

`FIRST_CONTACT_SENT` / `REENGAGEMENT_SENT` são gravados **depois** que o transporte aceita a mensagem. Quando o broker
não responde (5xx/timeout) a mensagem fica PENDING para conciliação e o evento é gravado com `details.uncertain=true`:
ela pode ter sido entregue, então conta para orçamento e frequência (lado conservador). Falhas definitivas (4xx) não
contam. `INVALID_TO` num primeiro contato inclui o telefone na supressão como `INVALID_NUMBER`. O `FIRST_CONTACT_SENT`
traz `details.legalBasis` (`CONSENT` ou `LEGITIMATE_INTEREST`), `legalBasisRecordId` e, no legítimo interesse,
`legalOpinionReference` (seção 3.0.1).

Bloqueios de política não contam como falha para o circuit breaker da instância (senão envios recusados travariam
também as respostas). O limitador de TPS e o circuit breaker existentes continuam valendo.

### 3.4 Fila do webhook da URA

O webhook `POST /api/integrations/whatsapp/instances/:instanceId/webhook` (corpo `{ to, text, eventId, priority?,
enabled? }`) recebe um pedido por ligação e a URA não repete. As checagens continuam as mesmas e na mesma ordem; o que
muda é o que acontece quando a recusa é só questão de tempo (`services/integrations/whatsapp-webhook/outbox.ts`):

| Recusa | Tratamento |
|---|---|
| `OUTREACH_PACING`, `OUTREACH_DAILY_CAP_REACHED`, `OUTREACH_TENANT_DAILY_CAP_REACHED`, `NUMBER_TOO_NEW`, `NUMBER_RESTRICTED` com `until` (sem bloqueio total), `OUTSIDE_CONTACT_HOURS`, número desconectado, limite de requisições | guarda em `whatsapp_webhook_outbox` e responde `202 { queued: true, status: 'PENDING', retryAt }` |
| qualquer outra (`FIRST_MESSAGE_NONCOMPLIANT`, `CONTACT_FOLLOW_UP_TOO_SOON`, `CONTACT_OPTED_OUT`, `CONTACT_SUPPRESSED`, …) | responde o erro; fica só o registro do desfecho (`FAILED` + código) |

- A rotina roda a cada 15 s e envia **uma mensagem por número por vez**, pela mesma função do envio direto: toda
  tentativa passa de novo por todas as checagens e grava os mesmos eventos. A fila não dá passagem a nada.
- Ordem: `priority` (`high` 2, `normal` 1, `low` 0) e depois a mais antiga. Mensagem nova não fura a fila: se há
  item esperando com prioridade igual ou maior, ela entra atrás.
- Prazo: `high` 24 h, `normal` 4 h, `low` 2 h. Vencido o prazo vira `EXPIRED`; recusa definitiva na hora do envio
  vira `FAILED` com o código em `lastErrorCode`. Falha de rede sem resposta **não** é repetida (a mensagem pode ter
  saído).
- Todo pedido autenticado e válido deixa uma linha com o desfecho: `SENT` (inclusive o que saiu na hora), `PENDING`,
  `FAILED` ou `EXPIRED` (inclusive o que só poderia sair depois do prazo). É o que a tela da integração conta.
- Repetição do mesmo `eventId` no mesmo número: se está `PENDING` ou `SENT`, responde 202 com o estado, sem reenviar;
  se foi `FAILED`/`EXPIRED`, o pedido é avaliado de novo (o texto ou a situação do número pode ter mudado).
- Até 300 pendentes por número; acima disso `429 WEBHOOK_QUEUE_FULL`.
- `enabled: false` responde 202 `SKIPPED` sem checar, enviar nem gravar.
- `GET …/webhook-credential` devolve `queue: { pending, sent, failed, expired, nextAttemptAt, reasons }` (últimas
  24 h), mostrado em "Integrar com a Kitvox".
- O texto só fica guardado enquanto a mensagem espera (é apagado ao encerrar); a linha encerrada, com telefone e
  código, é apagada depois de 7 dias.

## 4. Decisão: fail-closed só para primeiro contato

Antes de um primeiro contato a API relê restrição/cota no broker (`GET /instances/:id`, timeout
`OUTREACH_BROKER_STATE_TIMEOUT_MS`, padrão 1,5 s; não relê se o estado tem menos de 60 s).

* Broker respondeu → o estado é gravado (e as transições viram eventos) e usado.
* Broker fora **e** existe estado guardado (de qualquer idade — o broker só avisa quando algo muda) → usa o guardado.
* Broker fora **e** nunca houve estado → **recusa** com `NUMBER_RESTRICTED`, `reason: BROKER_STATE_UNKNOWN`,
  `until: null`.

Respostas e reengajamentos nunca consultam o broker (sem latência extra) e usam o estado guardado. Respostas nunca
são recusadas por falta de estado.

## 5. Opt-out

Detector (`opt-out.ts`): normaliza (minúsculas, sem acentos e pontuação, espaços colapsados) e casa quando
1. a mensagem inteira é uma palavra-chave; ou
2. tem até 4 palavras e começa com uma palavra-chave de palavra única; ou
3. contém uma frase-chave.

Palavras: `sair, pare, parar, cancelar, stop, descadastrar, remover, bloquear`.
Frases: `nao quero, nao me mande, nao mande mais, para de mandar, pare de mandar, pare de me mandar, por favor pare,
me tira da lista, me tire da lista, me tira dessa lista, me tire dessa lista, me remova, nao tenho interesse,
nao tenho mais interesse, nao me perturbe`.
Só como mensagem inteira: `para` ("Para!" casa; "para quando é o pagamento?" não).
Assim "quero sair do aluguel" **não** casa; "SAIR!", "pare por favor" e "não quero mais" casam. Falsos positivos
possíveis (ex.: "não quero perder essa oportunidade") foram aceitos: o custo de ignorar um pedido de saída é maior.

Efeito, no pipeline de entrada, **antes** da resposta automática da IA (que é pulada):
1. supressão `OPT_OUT` do telefone — tenant inteiro, todas as instâncias — e evento `OPT_OUT_RECEIVED`;
2. revogação (`revokedAt`) dos registros de base legal ativos do contato — consentimento e legítimo interesse (LGPD
   art. 8º, § 5º, e art. 18);
3. **uma** confirmação no mesmo ticket/instância com `outreach.optOutConfirmation` (padrão: "Pronto! Você não vai
   mais receber mensagens nossas por aqui. Se mudar de ideia, é só nos escrever."). Idempotente: um segundo "SAIR"
   não reenvia a confirmação, mas revoga de novo os consentimentos ativos (um consentimento gravado depois do primeiro
   opt-out sem a reversão explícita não sobrevive a um novo pedido de saída). Sem telefone do contato, o pedido é
   registrado (`OPT_OUT_RECEIVED` com `phoneMissing`) e os consentimentos são revogados, mas não há supressão nem
   confirmação.

Se gravar a supressão falhar, o erro sobe e o evento de entrada é reprocessado pela fila (a chave de dedupe só é
gravada depois do opt-out).

Depois disso: se o contato escrever de novo, as respostas dentro de 24 h dessa nova mensagem são permitidas. Mensagens
iniciadas pela empresa **continuam bloqueadas** até um novo consentimento explícito.

**Reversão do opt-out** (`POST /api/contacts/:contactId/consents` com `legalBasis=CONSENT`): quando o telefone tem
OPT_OUT, o corpo precisa trazer `acknowledgeOptOutReversal: true` **e** `collectedAt` posterior ao opt-out; senão a API
responde 409 `CONTACT_OPTED_OUT` e nada muda (nem o consentimento é gravado). Na reversão a entrada OPT_OUT é removida
e a auditoria grava `SUPPRESSION_REMOVED` com quem reverteu, quando, o id e a data do consentimento. Listas externas
(Não Me Perturbe, estadual) e reclamações não saem com consentimento.

## 6. Lista de supressão

* Chave: `sha256` dos dígitos E.164 canônicos + 4 últimos dígitos para exibição (o número não é guardado nem devolvido).
* Canonização: remove não-dígitos; sem `+`, descarta o prefixo internacional `00` ou o `0` de tronco
  (`011 98888-7777`) ou `0` + código de operadora (CSP) — `0 21 11 91234-5678`, `0xx21 11 91234-5678`, `015 11 3333-4444`
  (13–14 dígitos com um só `0` inicial, DDD sem `0`, assinante de 9 dígitos começando por 9 ou de 8 começando por 2–9;
  o que não fecha nessa forma fica **sem hash** e conta como inválido na importação, em vez de virar o hash de outro
  número); 10–11 dígitos sem `+` = número nacional (prefixa 55, inclusive DDD 55); com `+` o DDI informado
  é mantido (nunca prefixa 55 em número de outro país); celular brasileiro antigo de 8 dígitos (como aparece em JIDs
  do WhatsApp) ganha o nono dígito — assim a lista do Não Me Perturbe (13 dígitos) casa com o telefone que veio do
  WhatsApp (12 dígitos). Fora disso, 8–15 dígitos.
* Importação de texto/CSV: com cabeçalho, usa a coluna `telefone`/`phone`/`celular`/`numero`/`fone`; sem cabeçalho,
  só aceita células com cara de telefone brasileiro (datas e CPF/CNPJ ficam de fora) e uma linha com mais de um
  candidato conta como inválida.
* `POST /api/outreach/suppressions` com `OPT_OUT` (pedido recebido fora do WhatsApp) ou `COMPLAINT` (denúncia) também
  revoga os registros de base legal ativos (consentimento e legítimo interesse) de todos os contatos do tenant com esse
  número (principal ou secundário); a resposta traz `consentsRevoked`.
* Motivos: `OPT_OUT`, `NAO_ME_PERTURBE`, `STATE_LIST`, `MANUAL`, `INVALID_NUMBER`, `COMPLAINT`. Importação em lote só
  `NAO_ME_PERTURBE`/`STATE_LIST`/`MANUAL`. Exclusão pela API só `MANUAL`/`INVALID_NUMBER`.
* Sem FK para `contacts`: o opt-out sobrevive à exclusão e reimportação do contato.

## 7. Restrições informadas pelo broker

| Sinal | Efeito |
|---|---|
| Ack com `update.error: '463'` (WHATSAPP_MESSAGES_UPDATE) | Pausa primeiros contatos por 24 h (`REACHOUT_RESTRICTED_463`) + `RESTRICTION_DETECTED`. Rajadas de 463 geram um evento só. A mensagem nunca é reenviada |
| `WHATSAPP_INSTANCE_STATE` / `GET /instances/:id` com `restrictionActive: true` | Pausa até `restrictionEndsAt + 24 h` (sem fim informado: até o broker avisar que acabou) + `RESTRICTION_DETECTED` |
| `restrictionActive` volta a `false` | Mais 24 h de pausa (`RESTRICTION_COOLDOWN`), `RESTRICTION_CLEARED`, orçamento pela metade por 7 dias |
| `newChatCapStatus` | `FIRST_WARNING` → orçamento pela metade; `SECOND_WARNING`/`CAPPED` → pausa até o fim do ciclo; `CAP_WARNING` |
| `lastError` `TEMPORARILY_BANNED`/`LOCKED`/`BANNED` | Bloqueio total (inclusive respostas) até `banEndsAt` ou até o broker informar conexão sem erro; `RESTRICTION_DETECTED`/`RESTRICTION_CLEARED` |
| `firstConnectedAt` | Base da checagem 9 e da rampa. O valor informado **sempre** substitui o guardado; `null` (logout/wipe no broker) marca `numberSince` = agora |
| Número diferente do guardado (`phoneNumber` de `GET /instances/:id` ou a coluna `whatsapp_instances.phoneNumber`) | Número novo: `firstConnectedAt` e `numberSince` = agora (uma data informada anterior a agora é tratada como suspeita), a vez do ritmo é zerada e mensagens do número anterior deixam de contar para reengajamento e para estimar a idade do número |

**Decisão sobre `firstConnectedAt` mais antigo que o guardado (sem troca de número):** é aceito. Pelo contrato do
broker (`apps/whatsapp-broker/README.md`) a data é gravada no primeiro `connection: 'open'` do vínculo, sobrevive a
restart e só muda passando por `null` (logout/wipe). Portanto ela só "volta no tempo" quando (a) o valor guardado era
uma estimativa da API ("agora" carimbado sem dado do broker) — o broker sabe mais; (b) o `meta.json` do mesmo vínculo
foi restaurado — é o valor verdadeiro; ou (c) um `WHATSAPP_INSTANCE_STATE` antigo chegou depois de uma leitura de
`GET /instances/:id`. O caso (c) é transitório: a fila do broker é ordenada (o `null` do reset e a data nova vêm logo
atrás), o estado com mais de 60 s é relido antes de um primeiro contato e o ritmo de 90 s limita a no máximo um envio
nessa janela. Rejeitar datas mais antigas travaria por 72 h números já maduros sempre que a API carimbou uma estimativa.

O estado fica em `whatsapp_instances.metadata.outreach` e é escrito com `jsonb_set` atômico sob o mesmo lock por
instância. Pausas só terminam pelo tempo (vale o maior prazo) e também ficam em `outreach_events.details.pausedUntil`:
se uma sincronização de instâncias regravar `metadata` com uma cópia antiga, a pausa continua valendo pelo evento.

## 8. Configurações (`tenants.settings.outreach`)

```json
{
  "enabled": false,
  "identity": { "companyName": null, "cnpj": null, "partnerBank": null },
  "timezone": "America/Sao_Paulo",
  "contactHours": { "weekdays": ["09:00", "18:00"], "saturday": ["09:00", "13:00"] },
  "extraClosedDates": [],
  "optOutConfirmation": "Pronto! Você não vai mais receber mensagens nossas por aqui. Se mudar de ideia, é só nos escrever.",
  "firstMessageTemplate": "Olá{{nome}}, aqui é {{agente}}, da {{empresa}} (CNPJ {{cnpj}}), correspondente bancário do {{banco}}. Estou falando com você porque {{motivo}}. Recebemos seu contato por {{origem}}. Se não quiser receber nossas mensagens, responda SAIR.",
  "limits": {},
  "legalBasis": {
    "legitimateInterest": { "enabled": false, "reference": null, "enabledAt": null, "enabledById": null, "disabledAt": null, "disabledById": null }
  }
}
```

`legalBasis.legitimateInterest` (seção 3.0.1): só `enabled` e `reference` são aceitos no corpo; `enabled: true` sem
referência não vale (nem gravado por fora).

Horários e `limits` só ficam **mais restritivos**: valores mais permissivos são recortados para o padrão. Limites
disponíveis (padrão): `dailyCap` 80, `tenantDailyCap` 80 (soma de todos os números), `rampStart` 20, `rampStepPerWeek` 10, `pacingSeconds` 90, `newNumberHours` 72,
`followUpHours` 72, `maxUnanswered` 2, `cooldownDays` 90, `quotaUsageShare` 0,8, `healthMinSample` 20,
`replyRateHalveBelow` 0,10, `replyRatePauseBelow` 0,05, `replyRatePauseDays` 7, `possibleBlockRate` 0,05,
`possibleBlockPauseHours` 24, `restrictionBufferHours` 24, `postRestrictionDays` 7.

## 9. Endpoints

| Método e rota | Papel | Uso |
|---|---|---|
| `GET /api/outreach/settings` | qualquer | Configurações efetivas (+ padrões em `meta.defaults`) |
| `PUT /api/outreach/settings` | ADMIN | Atualização parcial; ativar exige identidade; ligar o legítimo interesse exige a referência do parecer (auditado em `SETTINGS_CHANGED`) |
| `GET /api/outreach/instances/:instanceId/health` | qualquer | Orçamento, pausas, bloqueio total, cota, taxas; `newNumberHours` (limite efetivo da checagem 9) e `newNumberUntil` (`firstConnectedAt` + `newNumberHours`; `null` sem data de primeira conexão) |
| `GET /api/outreach/suppressions?phone=` | qualquer (sem `phone`: ADMIN/SUPERVISOR) | Consulta/lista |
| `POST /api/outreach/suppressions` | qualquer | Inclui um telefone (com `OPT_OUT` ou `COMPLAINT`, revoga os registros de base legal do número: `consentsRevoked`) |
| `POST /api/outreach/suppressions/import` | ADMIN | CSV/texto ou JSON → `{ imported, duplicates, invalid }` |
| `DELETE /api/outreach/suppressions/:id` | ADMIN/SUPERVISOR | Só MANUAL/INVALID_NUMBER |
| `GET /api/outreach/first-message-preview?contactId=&instanceId=&motivo=` | qualquer | Modelo preenchido + checagem 12 |
| `GET/POST /api/contacts/:contactId/consents` | qualquer | Consentimentos (POST aceita `acknowledgeOptOutReversal`) |
| `PATCH /api/contacts/:contactId` | qualquer | Aceita `isInssBeneficiary` e `inssBenefitGrantedAt` |

Contrato completo: `packages/contracts/openapi.yaml` (tag `outreach`).

## 10. Dados

Migração `20270309000100_outreach_settings_changed_event`: novo valor `SETTINGS_CHANGED` em `OutreachEventType` (um
comando, fora de transação, idempotente). O legítimo interesse não precisa de migração de dados: a configuração fica em
JSON e os registros usam as colunas que `contact_consents` já tem.

Migração `20270308000100_consent_phone_and_contact_expiry`: `contact_consents.phoneHash`/`phoneLast4` (telefone para o qual o aceite foi dado; anuláveis, sem backfill) e o índice de `contact_vinculos.contactsExpiresAt` para a rotina do vencimento.

Migração `20270301000100_outreach_guardrails` (com rollback comentado no fim do arquivo): tabelas `contact_consents`
(somente inserção), `suppression_entries` e `outreach_events` (auditoria), colunas `contacts.isInssBeneficiary` e
`contacts.inssBenefitGrantedAt`. Estado do número e configurações ficam em JSON (sem migração).

Custo por envio (travado em `services/outreach/__tests__/policy-queries.spec.ts`): a política roda na pré-checagem e de
novo no despacho. Resposta: 4 consultas + 3 (no despacho o contato vem da leitura que o envio já fez para o telefone). Toda mensagem iniciada pela empresa soma uma leitura de vínculos (vencimento do contato vindo do Margens, checagem 0) e lê os consentimentos ativos numa consulta só; sem consentimento válido, mais uma leitura dos registros de legítimo interesse (seção 3.0.1).
Primeiro contato: 14 + 18 com histórico vazio (+2 por fase quando há primeiros contatos recentes a medir: respostas e
entregas), incluindo a reserva sob lock. Contagem do dia, última vez e taxa de resposta saem de uma leitura de
`FIRST_CONTACT_SENT` dos últimos 7 dias no índice `outreach_events (tenantId, instanceId, type, createdAt)`; a frequência
por contato usa `(tenantId, contactId, createdAt)`. O teto do tenant custa uma contagem por fase no índice
`(tenantId, type, createdAt)` (migração `20270306000200_outreach_events_tenant_type_index`, criada com `CONCURRENTLY` para não bloquear escritas) e o lock por tenant na reserva; sob o lock, a
leitura de eventos e a das instâncias são as mesmas que já serviam ao número. Em `messages` não há índice por contato (decisão da migração): a
busca da última mensagem recebida do contato em qualquer instância (checagem 6) é a consulta mais cara do primeiro
contato e do reengajamento.

## 11. Risco residual (leia antes de ativar)

* **O WhatsApp proíbe o negócio.** A versão em português da Política Comercial do WhatsApp datada de 23/09/2026 lista
  **"Créditos consignados"** entre os negócios proibidos. Nenhuma regra técnica aqui torna a operação permitida pelo
  WhatsApp: o número pode ser banido a qualquer momento, inclusive sem denúncias.
* **Cliente não oficial.** O broker usa uma biblioteca não oficial (Baileys) em vez da WhatsApp Business Platform. Isso
  viola os termos de uso do WhatsApp, não tem SLA e pode quebrar ou ser detectado a qualquer atualização.
* **Sinais incompletos.** Restrição, cota e banimentos dependem do que a biblioteca expõe; o WhatsApp pode restringir
  sem avisar. As pausas e limites reduzem o risco, não o eliminam.
* **Interpretação legal.** As exigências do INSS (IN 138/2022), do CMN (Res. 4.935/2021) e das leis estaduais foram
  traduzidas em regras objetivas por decisão da equipe; o jurídico deve validar, em especial: horário de contato por
  estado, uso de listas estaduais além de SP, e o que conta como "autorização direta" do beneficiário.
* **Prova de consentimento.** A API guarda o texto, a origem e um link de evidência informados pelo operador; a
  veracidade dessas informações é responsabilidade de quem registra. Para os leads do Margens abordados por legítimo
  interesse, a prova é o registro gravado pela integração (proveniência do dado) e a referência do parecer no tenant.

O caminho de menor risco continua sendo atender só quem escreve primeiro (padrão `enabled:false`) e migrar para a API
oficial do WhatsApp Business com modelos aprovados quando o negócio for elegível.

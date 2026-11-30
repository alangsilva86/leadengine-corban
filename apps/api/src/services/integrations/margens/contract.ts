/**
 * Contrato da integração Margens ↔ LeadEngine (versão 1).
 *
 * Este arquivo existe com o MESMO conteúdo nos dois repositórios:
 *   - LeadEngine: apps/api/src/services/integrations/margens/contract.ts
 *   - Margens:    apps/api/src/platform/integration/leadengine.contract.ts
 * Só tipos e constantes, sem dependências. Mudou aqui, mude lá.
 *
 * Direção das conexões: o Margens SEMPRE inicia. Ele envia eventos ao LeadEngine
 * e busca no LeadEngine a fila de retorno. O LeadEngine nunca chama o Margens.
 *
 * Papéis: o Margens é a fonte de vínculo, margem e contato enriquecido.
 * O LeadEngine é a fonte de conversa, funil, simulação de crédito e supressão.
 *
 * Vocabulário: "simulação" neste contrato é sempre simulação de CRÉDITO.
 * Registros de modo teste do Margens (isSimulation) nunca são enviados.
 */

// ── Transporte e assinatura ───────────────────────────────────────────────

export const INTEGRATION_CONTRACT_VERSION = 1 as const;

export const MARGENS_EVENTS_PATH = '/api/integrations/margens/events';
export const MARGENS_FEEDBACK_PATH = '/api/integrations/margens/feedback';
export const MARGENS_PING_PATH = '/api/integrations/margens/ping';

export const HEADER_KEY_ID = 'x-margens-key-id';
export const HEADER_TIMESTAMP = 'x-margens-timestamp';
export const HEADER_SIGNATURE = 'x-margens-signature';

/** Diferença máxima aceita entre o relógio de quem assina e o de quem confere. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
export const MAX_EVENTS_PER_REQUEST = 100;
export const MAX_FEEDBACK_PAGE = 200;

/**
 * Assinatura de toda requisição do Margens ao LeadEngine:
 *
 *   canonical = ['v1', timestamp, METHOD, pathWithQuery, sha256hex(rawBody)].join('\n')
 *   signature = 'v1=' + hex(HMAC-SHA256(secret, canonical))
 *
 * - timestamp: segundos Unix, em texto, o mesmo valor do cabeçalho.
 * - METHOD em maiúsculas. pathWithQuery exatamente como enviado (ex.: "/api/integrations/margens/feedback?after=12&limit=200").
 * - rawBody: os bytes do corpo como enviados; requisição sem corpo usa a string vazia.
 * - O LeadEngine resolve o tenant pelo keyId. O corpo nunca informa tenant.
 * - Comparação em tempo constante. Falha de assinatura, chave revogada ou relógio fora da tolerância: 401.
 */
export type SignedRequestHeaders = {
  [HEADER_KEY_ID]: string;
  [HEADER_TIMESTAMP]: string;
  [HEADER_SIGNATURE]: string;
};

// ── Tipos compartilhados ──────────────────────────────────────────────────

export type MarginProduct =
  | 'PAYROLL_LOAN'
  | 'CREDIT_CARD'
  | 'BENEFIT_PURCHASE'
  | 'BENEFIT_WITHDRAWAL'
  | 'BENEFIT'
  | 'EVENTUAL';

export type MarginAvailability = 'AVAILABLE' | 'ZERO' | 'NEGATIVE' | 'ABSENT' | 'NOT_OFFERED' | 'BLOCKED';

/** Valores em centavos inteiros. null = o portal não exibiu. undefined = tipo não lido para o produto. */
export type MarginSnapshot = {
  product: MarginProduct;
  totalCents?: number | null;
  reservedCents?: number | null;
  availableCents?: number | null;
  availability: MarginAvailability;
  /** Competência AAAA-MM, quando o portal informa. */
  referencePeriod?: string;
  /** Quando a margem foi lida no portal (ISO 8601). É a data que define o frescor. */
  observedAt: string;
  /** scheme://host do portal de origem. */
  sourceOrigin: string;
};

export type PhoneSnapshot = {
  /** E.164 com "+", ex.: "+5562991234567". */
  e164: string;
  kind: 'MOBILE' | 'LANDLINE';
  whatsapp?: boolean;
  verified?: boolean;
  ranking?: number;
  /**
   * Não Me Perturbe segundo a fonte. Telefone com `true` NUNCA é enviado.
   * `false` = verificado e livre. `null`/ausente = a fonte não verificou.
   */
  doNotDisturb?: boolean | null;
};

/**
 * Conjunto COMPLETO e atual de contatos do vínculo (não é um acréscimo).
 *
 * Tolerância do receptor: um contato individual ilegível nunca rejeita o evento.
 * E-mail malformado, telefone fora de E.164, itens além do limite (30 de cada) e
 * `ranking` não inteiro são descartados em silêncio; o evento segue com o que for
 * aproveitável. O emissor também filtra, mas o receptor não depende disso.
 */
export type ContactsSnapshot = {
  phones: PhoneSnapshot[];
  /**
   * Telefones que a fonte marcou como Não Me Perturbe (E.164). Nunca usados para
   * contato: o LeadEngine os registra na supressão e, se algum já for telefone do
   * contato, deixa de usá-lo. Cobre o caso em que a marca aparece DEPOIS do
   * encaminhamento.
   */
  blockedPhones?: string[];
  emails: string[];
  /** Quando o contato foi obtido da fonte (ISO 8601). */
  enrichedAt: string;
  /** Nome da fonte de dados cadastrais, para a trilha de proveniência. */
  source: string;
  /**
   * Depois desta data o Margens apaga o contato. O LeadEngine APLICA o vencimento por
   * conta própria, sem depender de um aviso: telefone que veio do Margens e nunca teve
   * conversa deixa de ser usado para contato ativo e é removido.
   */
  expiresAt?: string;
};

export type VinculoSnapshot = {
  /** Id opaco e estável do vínculo no Margens. É a chave externa no LeadEngine. */
  vinculoId: string;
  convenioId: string;
  convenioName: string;
  orgSeen: string;
  matricula: string;
  nameSeen: string;
  /** CPF mascarado (•••.DDD.DDD-••). O CPF completo não trafega nesta integração. */
  cpfMasked?: string;
  /**
   * Chave da pessoa: HMAC, com segredo próprio da integração, sobre a organização
   * e o hash interno do CPF (hex). Não permite recuperar o CPF.
   * Igual para todos os vínculos da mesma pessoa na mesma organização.
   * Ausente quando o portal não exibiu o CPF.
   */
  personKey?: string;
  bondType?: string;
  situation?: string;
  /** AAAA-MM-DD, quando o portal informa. */
  admissionDate?: string;
  lotacao?: string;
  /**
   * Só o que a ÚLTIMA leitura do vínculo exibiu. Se a última leitura não mostrou
   * margem alguma (servidor exonerado, por exemplo), vem vazio — margens de leituras
   * anteriores não são repetidas.
   */
  margins: MarginSnapshot[];
  /** Quando o vínculo foi lido no portal pela última vez (ISO 8601), tenha ou não exibido margem. */
  observedAt: string;
};

export type ActorRef = { id: string; displayName: string };

/**
 * Declaração do operador de que a pessoa aceitou ser contatada por WhatsApp.
 * Só existe quando o operador a registrou de forma explícita no Margens
 * (por exemplo, o aceite dado durante uma ligação). Nunca é gerada pelo sistema.
 *
 * Base legal no LeadEngine:
 *   - Todo vínculo encaminhado recebe um registro de LEGÍTIMO INTERESSE por telefone enviável,
 *     com a proveniência (vínculo, convênio, data da leitura, fonte do contato). Quando o tenant
 *     liga a abordagem por legítimo interesse (com a referência do parecer jurídico), esse
 *     registro libera o primeiro contato ativo.
 *   - Esta declaração cria, além disso, um CONSENTIMENTO direto (CONSENT/DIRECT) para o telefone
 *     informado. É o único caminho para CONSENT nesta integração; ele vale mesmo com o legítimo
 *     interesse desligado.
 * Opt-out, denúncia, Não Me Perturbe, horário, frequência e tetos continuam valendo nos dois casos.
 */
export type ConsentAttestation = {
  legalBasis: 'CONSENT';
  source: 'DIRECT';
  channel: 'CALL' | 'IN_PERSON' | 'OTHER';
  /** Quando a pessoa deu o aceite (ISO 8601). Não pode estar no futuro. */
  collectedAt: string;
  /** Texto do que foi perguntado e aceito. */
  consentText: string;
  /** Telefone para o qual o aceite vale (E.164). Precisa estar entre os telefones enviados. */
  phoneE164: string;
  attestedBy: ActorRef;
};

export type MargensApproachStatus =
  | 'NEW'
  | 'NO_ANSWER'
  | 'CONTACTED'
  | 'INTERESTED'
  | 'NOT_INTERESTED'
  | 'CONTRACTED'
  | 'DO_NOT_CONTACT';

// ── Envelope ──────────────────────────────────────────────────────────────

/**
 * `id` é a chave de idempotência (UUID). O receptor guarda os ids aplicados e
 * responde `duplicate` em reenvios. Entrega é "pelo menos uma vez".
 */
export type Envelope<T extends string, D> = {
  id: string;
  type: T;
  version: typeof INTEGRATION_CONTRACT_VERSION;
  /** Quando o fato aconteceu na origem (ISO 8601). */
  occurredAt: string;
  data: D;
};

// ── Margens → LeadEngine ──────────────────────────────────────────────────

/**
 * O operador encaminhou o vínculo para atendimento.
 * Regras de origem (aplicadas no SERVIDOR do Margens, antes de emitir):
 *   nunca enviar vínculo em modo teste, em DO_NOT_CONTACT, com óbito, ou sem margem lida;
 *   nunca enviar telefone com doNotDisturb === true.
 * No LeadEngine: cria ou atualiza contato, vínculo, margens e lead. Reenvio do mesmo
 * vínculo atualiza os dados, não duplica.
 */
export type VinculoHandoffEvent = Envelope<
  'vinculo.handoff',
  {
    vinculo: VinculoSnapshot;
    /** null = encaminhado sem contato (lead só para atendimento receptivo). */
    contacts: ContactsSnapshot | null;
    consent?: ConsentAttestation;
    approach?: { status: MargensApproachStatus; attempts: number; lastChannel?: 'CALL' | 'WHATSAPP' | 'EMAIL' };
    /** Anotação do operador, até 500 caracteres. Não deve conter CPF, telefone nem e-mail. */
    note?: string;
    requestedBy: ActorRef;
  }
>;

/**
 * Nova leitura de um vínculo já encaminhado. Substitui o conjunto de margens vigentes
 * (inclusive por um conjunto vazio) e a situação. `margins` e `observedAt` seguem a
 * mesma regra de `VinculoSnapshot`: só a última leitura, e a data dela.
 */
export type VinculoMarginUpdatedEvent = Envelope<
  'vinculo.margin_updated',
  {
    vinculoId: string;
    margins: MarginSnapshot[];
    observedAt: string;
    situation?: string;
  }
>;

/** Contato de um vínculo já encaminhado mudou. `contacts: null` = venceu ou foi apagado na origem. */
export type VinculoContactsUpdatedEvent = Envelope<
  'vinculo.contacts_updated',
  {
    vinculoId: string;
    contacts: ContactsSnapshot | null;
  }
>;

/**
 * A pessoa não pode mais ser contatada.
 * `phones` traz TODOS os telefones conhecidos no momento (E.164), ANTES de o Margens
 * apagá-los — inclusive os marcados como Não Me Perturbe, porque aqui o número só
 * serve para ser suprimido.
 * No LeadEngine: DO_NOT_CONTACT vira supressão por telefone (pedido do titular);
 * DECEASED bloqueia o contato de forma que a interface não consiga desfazer.
 * A supressão vale para a pessoa: alcança os demais vínculos com a mesma `personKey`.
 * Vínculo desconhecido NÃO rejeita o evento: a supressão por telefone é aplicada e o
 * resultado vem `applied` com o aviso `UNKNOWN_VINCULO`.
 *
 * Este evento nunca se perde: o Margens o enfileira mesmo com a conexão desabilitada
 * (desde que ela exista) e ele não expira na fila; é enviado quando a conexão voltar.
 * A reversão feita no Margens NÃO é propagada: no LeadEngine ela exige novo consentimento.
 */
export type VinculoSuppressedEvent = Envelope<
  'vinculo.suppressed',
  {
    vinculoId: string;
    personKey?: string;
    reason: 'DO_NOT_CONTACT' | 'DECEASED';
    phones: string[];
  }
>;

export type MargensEvent =
  | VinculoHandoffEvent
  | VinculoMarginUpdatedEvent
  | VinculoContactsUpdatedEvent
  | VinculoSuppressedEvent;

export type MargensEventType = MargensEvent['type'];

export type MargensEventsRequest = { events: MargensEvent[] };

export type MargensEventRejectionCode =
  | 'INVALID_PAYLOAD'
  | 'UNSUPPORTED_VERSION'
  | 'UNKNOWN_VINCULO'
  | 'INVALID_PHONE'
  | 'CONSENT_INVALID';

/**
 * POST events responde 200 com um resultado por evento, na mesma ordem, sempre que a
 * requisição está autenticada e o envelope `{ events: [...] }` é legível.
 *
 *   applied / duplicate  finais: não reenviar.
 *   rejected             final: o emissor registra o código e não insiste.
 *   retry                falha passageira ou inesperada AO APLICAR ESTE evento. O emissor
 *                        reenvia só ele, mais tarde, com espera crescente. Um evento em
 *                        `retry` nunca segura os demais: a fila do emissor não tem
 *                        bloqueio de cabeça de fila.
 *
 * Resposta diferente de 200 (401, 403, 429, 4xx de envelope, 5xx) ou erro de rede: nada
 * foi confirmado; o emissor reenvia o lote inteiro com espera crescente. Reenvio é seguro
 * porque todo evento é idempotente pelo `id`.
 *
 * Avisos não mudam o status. Um consentimento inválido NÃO rejeita o encaminhamento: o
 * lead entra sem consentimento e o resultado traz `warnings: ['CONSENT_INVALID']`.
 * Telefone ilegível numa supressão vira o aviso `INVALID_PHONE`.
 */
export type MargensEventResult = {
  id: string;
  status: 'applied' | 'duplicate' | 'rejected' | 'retry';
  code?: MargensEventRejectionCode;
  warnings?: MargensEventRejectionCode[];
};

export type MargensEventsResponse = { results: MargensEventResult[] };

export type MargensPingResponse = { ok: true; contractVersion: number; serverTime: string };

// ── LeadEngine → Margens (fila de retorno) ────────────────────────────────

export type LeadEngineStage =
  | 'novo'
  | 'contato'
  | 'qualificacao'
  | 'proposta'
  | 'documentacao'
  | 'averbacao'
  | 'liquidacao'
  | 'ganho'
  | 'perdido'
  | 'reciclar';

export type LossReasonCode =
  | 'sem_interesse'
  | 'orcamento'
  | 'concorrencia'
  | 'documentacao'
  | 'numero_errado'
  | 'sem_margem'
  | 'falecido'
  | 'outro';

/**
 * Todo evento de retorno traz `seq` (cursor crescente por tenant, em texto) e
 * `vinculoIds`: os vínculos do Margens a que o fato se aplica. Um fato do contato
 * (resposta, opt-out) vale para todos os vínculos daquele contato; um fato de uma
 * simulação ou proposta vale para o vínculo escolhido.
 */
type FeedbackEnvelope<T extends string, D> = Envelope<T, D & { vinculoIds: string[] }> & { seq: string };

/** Uma mensagem ativa saiu pelo WhatsApp e foi aceita pelo transporte. */
export type OutreachSentFeedback = FeedbackEnvelope<
  'outreach.sent',
  { channel: 'WHATSAPP'; kind: 'FIRST_CONTACT' | 'REENGAGEMENT' }
>;

/** A pessoa respondeu no WhatsApp. */
export type ContactRepliedFeedback = FeedbackEnvelope<'contact.replied', { channel: 'WHATSAPP' }>;

export type LeadStageChangedFeedback = FeedbackEnvelope<
  'lead.stage_changed',
  { from: LeadEngineStage | null; to: LeadEngineStage; lossReason?: LossReasonCode }
>;

/**
 * Pedido do titular para não ser contatado, ou denúncia. Vale para a PESSOA: todos os vínculos.
 * Também é emitido quando um `vinculo.handoff` chega para alguém cujo telefone JÁ estava
 * suprimido por pedido ou denúncia no LeadEngine: o Margens precisa saber, mesmo que o
 * pedido seja anterior ao encaminhamento.
 */
export type ContactOptedOutFeedback = FeedbackEnvelope<'contact.opted_out', { reason: 'OPT_OUT' | 'COMPLAINT' }>;

/** O número não existe no WhatsApp ou pertence a outra pessoa. */
export type ContactInvalidNumberFeedback = FeedbackEnvelope<
  'contact.invalid_number',
  { reason: 'NOT_ON_WHATSAPP' | 'WRONG_PERSON'; phoneLast4: string }
>;

export type CreditSimulationSummary = {
  simulationId: string;
  product: MarginProduct;
  installmentCents: number;
  termMonths: number;
  /** Taxa mensal em pontos-base (1,80% a.m. = 180). */
  monthlyRateBps: number;
  releasedCents: number;
  bank?: string;
  marginAvailability?: 'AVAILABLE' | 'BLOCKED';
};

export type SimulationCreatedFeedback = FeedbackEnvelope<'simulation.created', { simulation: CreditSimulationSummary }>;

/** Negócio fechado. Campos opcionais porque o operador pode não informar todos. */
export type DealWonFeedback = FeedbackEnvelope<
  'deal.won',
  {
    product?: MarginProduct;
    installmentCents?: number;
    termMonths?: number;
    releasedCents?: number;
    bank?: string;
    closedAt: string;
  }
>;

/**
 * O atendente pediu uma leitura nova da margem. O Margens registra o pedido para o
 * operador executar; NÃO dispara consulta ao portal sozinho.
 */
export type MarginRefreshRequestedFeedback = FeedbackEnvelope<'margin.refresh_requested', { requestedBy: ActorRef }>;

export type LeadEngineFeedbackEvent =
  | OutreachSentFeedback
  | ContactRepliedFeedback
  | LeadStageChangedFeedback
  | ContactOptedOutFeedback
  | ContactInvalidNumberFeedback
  | SimulationCreatedFeedback
  | DealWonFeedback
  | MarginRefreshRequestedFeedback;

export type LeadEngineFeedbackType = LeadEngineFeedbackEvent['type'];

/**
 * GET feedback?after=<seq>&limit=<1..200>. `after` ausente = desde o início.
 * Eventos em ordem crescente de `seq`. `nextCursor` é o `seq` do último evento
 * devolvido (ou o `after` recebido, se a página veio vazia). O Margens guarda o
 * cursor só depois de aplicar a página e deduplica por `id`.
 */
export type LeadEngineFeedbackResponse = {
  events: LeadEngineFeedbackEvent[];
  nextCursor: string;
  hasMore: boolean;
};

/**
 * Como o Margens aplica o retorno ao estado de abordagem do vínculo.
 * Regra geral: um retorno nunca rebaixa o status (ordem abaixo) nem altera DO_NOT_CONTACT.
 *
 *   NEW < NO_ANSWER < CONTACTED < INTERESTED < CONTRACTED
 *   NOT_INTERESTED só é gravado por `lead.stage_changed` com to='perdido'.
 *
 *   outreach.sent              → atividade WHATSAPP, resultado NO_ANSWER (conta como tentativa)
 *   contact.replied            → CONTACTED
 *   lead.stage_changed
 *     novo, contato            → sem mudança de status (só registro)
 *     qualificacao … liquidacao→ INTERESTED
 *     ganho                    → CONTRACTED
 *     perdido                  → NOT_INTERESTED (lossReason no registro)
 *     reciclar                 → CONTACTED
 *   contact.opted_out          → DO_NOT_CONTACT em TODOS os vínculos da pessoa
 *   contact.invalid_number     → registro, sem mudança de status
 *   simulation.created         → INTERESTED
 *   deal.won                   → CONTRACTED
 *   margin.refresh_requested   → pedido de reconsulta visível ao operador
 *
 * Casos de borda:
 *   - A partir de NOT_INTERESTED, o status só muda com um fato que leve a CONTACTED ou
 *     acima; um `outreach.sent` sozinho não reabre.
 *   - `perdido` não desfaz CONTRACTED.
 *   - Em DO_NOT_CONTACT o estado fica intacto (inclusive as tentativas); só a atividade
 *     é registrada.
 *   - Evento de tipo ou versão desconhecida é ignorado e contado; o cursor passa por ele.
 *   - Um NÃO CONTATAR que nasceu de `contact.opted_out` não é devolvido como
 *     `vinculo.suppressed`, e uma supressão que nasceu de `vinculo.suppressed` não é
 *     devolvida como `contact.opted_out`: não há eco.
 *   - Um evento em `retry` pode chegar depois de eventos mais novos do mesmo vínculo.
 *     Por isso margens e contatos só substituem o que existe quando são mais recentes.
 */
export const APPROACH_STATUS_RANK: Record<Exclude<MargensApproachStatus, 'NOT_INTERESTED' | 'DO_NOT_CONTACT'>, number> = {
  NEW: 0,
  NO_ANSWER: 1,
  CONTACTED: 2,
  INTERESTED: 3,
  CONTRACTED: 4,
};

import { DomainError } from '@ticketz/core';

/**
 * Bloqueios de política de outreach (docs/outreach-guardrails.md).
 *
 * Os códigos NÃO começam com `INSTANCE_`/`BROKER_` (o web trata esses como problema de conexão) e não estão no
 * conjunto de códigos que o web repete automaticamente. O errorHandler global responde
 * `{ success:false, error:{ code, message, details } }` com o status HTTP abaixo; a fronteira de envio
 * (routes/messages/send-errors.ts) não os reconhece e os devolve intactos ao errorHandler.
 */
export const OUTREACH_ERROR_STATUS = {
  OUTREACH_DISABLED: 409,
  CONTACT_OPTED_OUT: 409,
  CONTACT_SUPPRESSED: 409,
  CONTACT_DATA_EXPIRED: 409,
  MISSING_LEGAL_BASIS: 422,
  INSS_CONTACT_RESTRICTED: 422,
  OUTSIDE_CONTACT_HOURS: 409,
  CONTACT_FOLLOW_UP_TOO_SOON: 429,
  CONTACT_COOLDOWN: 409,
  NUMBER_RESTRICTED: 423,
  NUMBER_TOO_NEW: 409,
  OUTREACH_DAILY_CAP_REACHED: 429,
  OUTREACH_TENANT_DAILY_CAP_REACHED: 429,
  OUTREACH_PACING: 429,
  FIRST_MESSAGE_NONCOMPLIANT: 422,
  OUTREACH_IDENTITY_REQUIRED: 400,
} as const;

export type OutreachErrorCode = keyof typeof OUTREACH_ERROR_STATUS;

export const OUTREACH_ERROR_CODES = Object.keys(OUTREACH_ERROR_STATUS) as OutreachErrorCode[];

/** Mensagens pt-BR exibidas ao operador (o web tem cópia própria por código; estas são o fallback). */
export const OUTREACH_ERROR_MESSAGES: Record<OutreachErrorCode, string> = {
  // Mesmo texto da política anterior (janela de 24 h): com outreach desligado nada muda para o operador.
  OUTREACH_DISABLED: 'A janela de atendimento do WhatsApp está fechada.',
  CONTACT_OPTED_OUT: 'O contato pediu para não receber mensagens. Só é possível responder se ele voltar a escrever.',
  CONTACT_SUPPRESSED: 'Este número está em uma lista de bloqueio e não pode receber mensagens da empresa.',
  CONTACT_DATA_EXPIRED:
    'O telefone deste contato veio do Margens e o prazo de uso venceu: ele foi removido. Peça um novo encaminhamento ou cadastre um telefone informado pelo próprio cliente.',
  MISSING_LEGAL_BASIS:
    'Registre o consentimento do contato (origem, data e texto aceito) antes do primeiro contato.',
  INSS_CONTACT_RESTRICTED:
    'Beneficiário do INSS: o primeiro contato só é permitido 180 dias após a concessão do benefício e com autorização dada diretamente à empresa.',
  OUTSIDE_CONTACT_HOURS: 'Fora do horário permitido para iniciar conversas.',
  CONTACT_FOLLOW_UP_TOO_SOON:
    'O contato ainda não respondeu; o próximo envio só é permitido 72 h depois da mensagem anterior.',
  CONTACT_COOLDOWN: 'O contato não respondeu às últimas mensagens; novos envios estão pausados por 90 dias.',
  NUMBER_RESTRICTED: 'Este número de WhatsApp está com restrição e não pode enviar esta mensagem agora.',
  NUMBER_TOO_NEW: 'Número conectado há menos de 72 h: por enquanto ele só responde a quem escrever.',
  OUTREACH_DAILY_CAP_REACHED: 'Limite diário de primeiros contatos deste número atingido.',
  OUTREACH_TENANT_DAILY_CAP_REACHED:
    'Limite diário de primeiros contatos da empresa atingido (soma de todos os números). Volte a iniciar conversas amanhã.',
  OUTREACH_PACING: 'Aguarde o intervalo mínimo entre primeiros contatos deste número.',
  FIRST_MESSAGE_NONCOMPLIANT:
    'A primeira mensagem precisa identificar a empresa, orientar a responder SAIR e não pode ter links nem anexos.',
  OUTREACH_IDENTITY_REQUIRED: 'Para ativar, informe nome da empresa, CNPJ e banco parceiro.',
};

export class OutreachPolicyError extends DomainError {
  public readonly status: number;
  public override readonly code: OutreachErrorCode;
  public override readonly details: Record<string, unknown>;

  constructor(code: OutreachErrorCode, details: Record<string, unknown> = {}, message?: string) {
    super(message ?? OUTREACH_ERROR_MESSAGES[code], code, details);
    this.name = 'OutreachPolicyError';
    this.code = code;
    this.details = details;
    this.status = OUTREACH_ERROR_STATUS[code];
  }
}

const OUTREACH_CODE_SET = new Set<string>(OUTREACH_ERROR_CODES);

/** Reconhece também instâncias vindas de outro bundle (mesmo critério de `name` do errorHandler). */
export const isOutreachPolicyError = (error: unknown): error is OutreachPolicyError => {
  if (error instanceof OutreachPolicyError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown; status?: unknown };
  return (
    candidate.name === 'OutreachPolicyError' &&
    typeof candidate.code === 'string' &&
    OUTREACH_CODE_SET.has(candidate.code) &&
    typeof candidate.status === 'number'
  );
};

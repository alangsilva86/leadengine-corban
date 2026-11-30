/**
 * Tradução dos erros da Graph API em causas e ações em português. A tela nunca mostra o erro cru da Meta: mostra
 * `title` + `action`; o código original fica em "Detalhes técnicos".
 *
 * Códigos estáveis (MetaIssueCode) também são gravados em MetaAsset.statusCode.
 */

export type MetaErrorCategory =
  | 'TOKEN_INVALID'
  | 'PERMISSION'
  | 'OUTSIDE_WINDOW'
  | 'USER_UNAVAILABLE'
  | 'RATE_LIMIT'
  | 'INVALID_PARAM'
  | 'TRANSIENT'
  | 'UNKNOWN';

export type MetaIssueCode =
  | 'TOKEN_INVALID'
  | 'PASSWORD_CHANGED'
  | 'APP_REMOVED'
  | 'PERMISSION_MISSING'
  | 'PAGE_ROLE_LOST'
  | 'IG_MESSAGES_ACCESS_OFF'
  | 'IG_NOT_PROFESSIONAL'
  | 'LEADS_ACCESS_BLOCKED'
  | 'WEBHOOK_UNSUBSCRIBED'
  | 'OUTSIDE_WINDOW'
  | 'USER_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'UNKNOWN';

export type MetaIssueCopy = {
  /** Frase curta para o selo/linha ("Instagram sem acesso às mensagens"). */
  title: string;
  /** O que fazer, em segunda pessoa, verbo primeiro. */
  action: string;
  /** Sem isso o ativo deixa de funcionar (DISCONNECTED) ou funciona em parte (NEEDS_ATTENTION)? */
  severity: 'DISCONNECTED' | 'NEEDS_ATTENTION' | 'TRANSIENT';
  helpUrl?: string;
};

export const META_ISSUE_COPY: Record<MetaIssueCode, MetaIssueCopy> = {
  TOKEN_INVALID: {
    title: 'A autorização da Meta expirou',
    action: 'Clique em Reconectar e entre com uma conta que administra a Página.',
    severity: 'DISCONNECTED',
  },
  PASSWORD_CHANGED: {
    title: 'A senha do Facebook de quem conectou foi trocada',
    action: 'Clique em Reconectar para autorizar de novo. Suas filas e regras continuam como estão.',
    severity: 'DISCONNECTED',
  },
  APP_REMOVED: {
    title: 'O LeadEngine foi removido das integrações da sua empresa na Meta',
    action: 'Clique em Reconectar e autorize o LeadEngine novamente.',
    severity: 'DISCONNECTED',
  },
  PERMISSION_MISSING: {
    title: 'Falta uma permissão para o LeadEngine',
    action: 'Clique em Revisar acesso na Meta e mantenha todas as opções marcadas.',
    severity: 'DISCONNECTED',
  },
  PAGE_ROLE_LOST: {
    title: 'Quem conectou não tem mais acesso a esta Página',
    action: 'Peça para alguém que administra a Página clicar em Reconectar.',
    severity: 'DISCONNECTED',
  },
  IG_MESSAGES_ACCESS_OFF: {
    title: 'Instagram sem acesso às mensagens',
    action:
      'No app do Instagram, abra Configurações e atividade › Mensagens e respostas ao story › Controles de mensagens › Ferramentas conectadas e ative Permitir acesso às mensagens.',
    severity: 'NEEDS_ATTENTION',
    helpUrl: 'https://help.instagram.com/',
  },
  IG_NOT_PROFESSIONAL: {
    title: 'Esta conta do Instagram não é profissional',
    action: 'No app do Instagram, mude para conta comercial ou de criador e vincule-a à Página do Facebook.',
    severity: 'DISCONNECTED',
  },
  LEADS_ACCESS_BLOCKED: {
    title: 'A Meta bloqueou o acesso do LeadEngine aos leads desta Página',
    action:
      'Um administrador do portfólio precisa liberar em Configurações do negócio › Integrações › Acesso a leads › CRMs, escolhendo o LeadEngine.',
    severity: 'NEEDS_ATTENTION',
    helpUrl: 'https://business.facebook.com/settings/leads-accesses',
  },
  WEBHOOK_UNSUBSCRIBED: {
    title: 'A Página parou de enviar eventos para o LeadEngine',
    action: 'Clique em Reconectar para voltar a receber mensagens e leads.',
    severity: 'DISCONNECTED',
  },
  OUTSIDE_WINDOW: {
    title: 'A janela de resposta desta conversa fechou',
    action: 'Você poderá responder quando o cliente escrever de novo.',
    severity: 'TRANSIENT',
  },
  USER_UNAVAILABLE: {
    title: 'O cliente não pode receber mensagens agora',
    action: 'A pessoa bloqueou a Página ou excluiu a conta. Tente outro canal.',
    severity: 'TRANSIENT',
  },
  RATE_LIMITED: {
    title: 'A Meta limitou temporariamente os envios',
    action: 'Aguarde alguns minutos; o LeadEngine tenta de novo sozinho.',
    severity: 'TRANSIENT',
  },
  UNKNOWN: {
    title: 'A Meta recusou a operação',
    action: 'Tente de novo. Se continuar, copie os detalhes técnicos e fale com o suporte.',
    severity: 'TRANSIENT',
  },
};

export type MetaGraphErrorBody = {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  fbtrace_id?: string;
  error_user_title?: string;
  error_user_msg?: string;
};

export class MetaGraphError extends Error {
  public readonly httpStatus: number;
  public readonly code: number | null;
  public readonly subcode: number | null;
  public readonly type: string | null;
  public readonly fbtraceId: string | null;
  public readonly category: MetaErrorCategory;
  public readonly issue: MetaIssueCode;

  constructor(httpStatus: number, body: MetaGraphErrorBody | null, context?: string) {
    const message = body?.message ?? `Graph API respondeu ${httpStatus}`;
    super(context ? `${context}: ${message}` : message);
    this.name = 'MetaGraphError';
    this.httpStatus = httpStatus;
    this.code = typeof body?.code === 'number' ? body.code : null;
    this.subcode = typeof body?.error_subcode === 'number' ? body.error_subcode : null;
    this.type = body?.type ?? null;
    this.fbtraceId = body?.fbtrace_id ?? null;
    const classified = classifyMetaError(this.code, this.subcode, message);
    this.category = classified.category;
    this.issue = classified.issue;
  }

  /** Detalhes técnicos seguros para mostrar/copiar (sem token). */
  toTechnicalDetails() {
    return { code: this.code, subcode: this.subcode, type: this.type, fbtraceId: this.fbtraceId, message: this.message };
  }
}

/**
 * Classificação pelos códigos documentados (190/10/200/551/4/17/32/613/80006/100) e pelos subcódigos de token.
 * Texto da mensagem só é usado como desempate para o caso do Instagram sem acesso às mensagens e do Leads Access.
 */
export const classifyMetaError = (
  code: number | null,
  subcode: number | null,
  message = ''
): { category: MetaErrorCategory; issue: MetaIssueCode } => {
  const text = message.toLowerCase();

  if (code === 190) {
    if (subcode === 460) return { category: 'TOKEN_INVALID', issue: 'PASSWORD_CHANGED' };
    if (subcode === 458) return { category: 'TOKEN_INVALID', issue: 'APP_REMOVED' };
    return { category: 'TOKEN_INVALID', issue: 'TOKEN_INVALID' };
  }
  if (code === 10 && subcode === 2018278) return { category: 'OUTSIDE_WINDOW', issue: 'OUTSIDE_WINDOW' };
  if (code === 551 || subcode === 1545041) return { category: 'USER_UNAVAILABLE', issue: 'USER_UNAVAILABLE' };
  if (code !== null && [4, 17, 32, 613, 80006, 80001, 80002].includes(code)) {
    return { category: 'RATE_LIMIT', issue: 'RATE_LIMITED' };
  }
  if (text.includes('lead access') || text.includes('leads access') || text.includes('crm access')) {
    return { category: 'PERMISSION', issue: 'LEADS_ACCESS_BLOCKED' };
  }
  if (code === 200 || code === 10 || code === 3) {
    if (text.includes('instagram') && (text.includes('messag') || text.includes('access'))) {
      return { category: 'PERMISSION', issue: 'IG_MESSAGES_ACCESS_OFF' };
    }
    if (text.includes('role') || text.includes('task')) return { category: 'PERMISSION', issue: 'PAGE_ROLE_LOST' };
    return { category: 'PERMISSION', issue: 'PERMISSION_MISSING' };
  }
  if (code === 100) return { category: 'INVALID_PARAM', issue: 'UNKNOWN' };
  if (code === 1 || code === 2) return { category: 'TRANSIENT', issue: 'UNKNOWN' };
  return { category: 'UNKNOWN', issue: 'UNKNOWN' };
};

export const describeMetaIssue = (issue: MetaIssueCode) => ({ code: issue, ...META_ISSUE_COPY[issue] });

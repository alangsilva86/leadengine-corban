import { describeMetaIssue, META_ISSUE_COPY, MetaGraphError, type MetaIssueCode } from '../errors';

/**
 * Códigos de problema dos recebimentos de Lead Ads (MetaLeadIntake.errorCode). Os da Meta (errors.ts) mais os do
 * próprio processamento, todos com frase e ação em português para a tela.
 */

export type LeadIntakeErrorCode =
  | MetaIssueCode
  /** Formulário ainda desligado no LeadEngine: o lead espera e é processado quando ligarem. */
  | 'FORM_DISABLED'
  /** A Meta não devolveu o lead (apagado, expirado após 90 dias ou ID inválido). */
  | 'LEAD_UNAVAILABLE'
  /** Página do lead não está (mais) conectada a este tenant. */
  | 'ASSET_NOT_FOUND'
  /** Falha temporária (rede, limite da Meta, banco): tentamos de novo sozinhos. */
  | 'META_TEMPORARY'
  | 'PROCESSING_ERROR';

export type IssueView = { code: string; title: string; action: string; helpUrl?: string };

const LOCAL_COPY: Record<Exclude<LeadIntakeErrorCode, MetaIssueCode>, { title: string; action: string }> = {
  FORM_DISABLED: {
    title: 'Formulário desligado no LeadEngine',
    action: 'Ligue o formulário: os leads guardados até agora entram na hora, nenhum é perdido.',
  },
  LEAD_UNAVAILABLE: {
    title: 'A Meta não devolveu este lead',
    action: 'O lead pode ter sido apagado ou ter mais de 90 dias. Tentamos de novo na próxima reconciliação.',
  },
  ASSET_NOT_FOUND: {
    title: 'A Página deste formulário não está conectada',
    action: 'Conecte a Página em Canais › Facebook e Instagram e libere os leads.',
  },
  META_TEMPORARY: {
    title: 'A Meta não respondeu agora',
    action: 'Aguarde: o LeadEngine tenta de novo sozinho.',
  },
  PROCESSING_ERROR: {
    title: 'Não conseguimos gravar este lead',
    action: 'Tentamos de novo na próxima reconciliação. Se continuar, fale com o suporte.',
  },
};

const isMetaIssueCode = (code: string): code is MetaIssueCode => Object.prototype.hasOwnProperty.call(META_ISSUE_COPY, code);

export const describeIntakeIssue = (code: string | null | undefined): IssueView | null => {
  if (!code) return null;
  if (isMetaIssueCode(code)) {
    const { title, action, helpUrl } = describeMetaIssue(code);
    return { code, title, action, ...(helpUrl ? { helpUrl } : {}) };
  }
  const local = LOCAL_COPY[code as keyof typeof LOCAL_COPY];
  return local ? { code, ...local } : { code, ...LOCAL_COPY.PROCESSING_ERROR };
};

/**
 * O que fazer com um erro da Graph ao LER leads:
 *   - 'blocked'      permissão/token: recebimento FAILED, problema gravado no ativo; a reconciliação tenta de novo;
 *   - 'unavailable'  lead que a Meta não devolve (código 100): FAILED, sem mexer no ativo;
 *   - 'transient'    rede, limite, erro desconhecido: tentar de novo (o worker do webhook refaz).
 *
 * Erro de permissão ao ler um lead é, na prática, o Leads Access Manager bloqueando o LeadEngine (a Meta responde
 * #200/#10 genérico), por isso vira LEADS_ACCESS_BLOCKED — exceto quando a causa é a função na Página.
 */
export const classifyLeadsGraphError = (
  error: MetaGraphError
): { kind: 'blocked'; issue: MetaIssueCode } | { kind: 'unavailable' } | { kind: 'transient' } => {
  if (error.category === 'TOKEN_INVALID') return { kind: 'blocked', issue: error.issue };
  if (error.category === 'PERMISSION') {
    return { kind: 'blocked', issue: error.issue === 'PAGE_ROLE_LOST' ? 'PAGE_ROLE_LOST' : 'LEADS_ACCESS_BLOCKED' };
  }
  if (error.category === 'INVALID_PARAM') return { kind: 'unavailable' };
  return { kind: 'transient' };
};

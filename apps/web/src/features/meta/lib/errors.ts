import { getFriendlyErrorMessage } from '@/lib/errors.js';

import type { MetaIssue } from '../types';

/**
 * Problema pronto para a tela: título + ação (vindos do `issue` da API quando houver) e os detalhes técnicos,
 * que só aparecem dentro de "Detalhes técnicos".
 */
export type ResolvedMetaProblem = {
  title: string;
  action: string;
  helpUrl?: string | undefined;
  code: string | null;
  technical: string | null;
};

type Copy = { title: string; action: string };

const UNKNOWN_COPY: Copy = {
  title: 'A Meta não concluiu o login',
  action: 'Tente de novo. Se continuar, copie os detalhes técnicos e fale com o suporte.',
};

const FORBIDDEN_COPY: Copy = {
  title: 'Só administradores podem fazer isso',
  action: 'Peça a um administrador da sua empresa para fazer esta alteração.',
};

const LOCAL_COPY: Record<string, Copy | undefined> = {
  META_NOT_CONFIGURED: {
    title: 'A integração com a Meta ainda não foi ativada',
    action: 'Peça a quem administra a plataforma para configurar o app da Meta.',
  },
  access_denied: {
    title: 'O login na Meta foi cancelado',
    action: 'Clique em Continuar com o Facebook e confirme as permissões para conectar.',
  },
  user_denied: {
    title: 'O login na Meta foi cancelado',
    action: 'Clique em Continuar com o Facebook e confirme as permissões para conectar.',
  },
  STATE_INVALID: {
    title: 'O login demorou demais e expirou',
    action: 'Comece de novo: clique em Continuar com o Facebook.',
  },
  STATE_EXPIRED: {
    title: 'O login demorou demais e expirou',
    action: 'Comece de novo: clique em Continuar com o Facebook.',
  },
  AUTHORIZATION_EXPIRED: {
    title: 'Esta autorização expirou',
    action: 'Faça o login na Meta de novo para escolher as contas.',
  },
  AUTHORIZATION_CONSUMED: {
    title: 'Estas contas já foram conectadas',
    action: 'Feche esta janela e confira a lista de contas conectadas.',
  },
  FORBIDDEN: {
    title: 'Só administradores podem fazer isso',
    action: 'Peça a um administrador da sua empresa para fazer esta alteração.',
  },
  popup_closed: {
    title: 'A janela da Meta foi fechada antes de terminar',
    action: 'Clique em Abrir de novo para continuar o login.',
  },
  unknown: {
    title: 'A Meta não concluiu o login',
    action: 'Tente de novo. Se continuar, copie os detalhes técnicos e fale com o suporte.',
  },
};

const isIssue = (value: unknown): value is MetaIssue =>
  Boolean(value && typeof value === 'object' && typeof (value as MetaIssue).title === 'string' && typeof (value as MetaIssue).action === 'string');

const findIssue = (error: any): MetaIssue | null => {
  const candidates = [
    error?.issue,
    error?.payload?.issue,
    error?.payload?.error?.issue,
    error?.payload?.error?.details?.issue,
    error?.payload?.data?.issue,
  ];
  return candidates.find(isIssue) ?? null;
};

const technicalOf = (error: any, code: string | null): string | null => {
  if (!error) return code;
  const parts: string[] = [];
  if (typeof error.status === 'number') parts.push(`HTTP ${error.status}`);
  if (code) parts.push(code);
  const message = error?.payload?.error?.message ?? error?.message;
  if (typeof message === 'string' && message.trim()) parts.push(message.trim());
  const details = error?.payload?.error?.details;
  if (details && typeof details === 'object') {
    try {
      parts.push(JSON.stringify(details));
    } catch {
      // detalhes não serializáveis
    }
  }
  return parts.length > 0 ? parts.join(' · ') : null;
};

export const issueToProblem = (issue: MetaIssue, technical?: string | null): ResolvedMetaProblem => ({
  title: issue.title,
  action: issue.action,
  helpUrl: issue.helpUrl,
  code: issue.code ?? null,
  technical: technical ?? issue.code ?? null,
});

/** Converte erro da API (ou código do pop-up) em título + ação. */
export const resolveMetaProblem = (error: unknown, fallbackTitle = 'Não foi possível concluir'): ResolvedMetaProblem => {
  const err = error as any;
  const code: string | null =
    (typeof err?.payload?.error?.code === 'string' && err.payload.error.code) ||
    (typeof err?.code === 'string' && err.code) ||
    null;
  const issue = findIssue(err);
  if (issue) return issueToProblem(issue, technicalOf(err, issue.code ?? code));
  const local = code ? LOCAL_COPY[code] : undefined;
  if (local) return { ...local, code, technical: technicalOf(err, code) };
  if (err?.status === 403) return { ...FORBIDDEN_COPY, code, technical: technicalOf(err, code) };
  return {
    title: fallbackTitle,
    action: getFriendlyErrorMessage(err, 'Tente de novo em instantes.'),
    code,
    technical: technicalOf(err, code),
  };
};

/** Erro vindo do pop-up (`meta:error`) ou do redirecionamento (`?metaError=`). */
export const resolveOAuthProblem = (code: string, message?: string): ResolvedMetaProblem => {
  const local = LOCAL_COPY[code] ?? UNKNOWN_COPY;
  return { ...local, code, technical: [code, message].filter(Boolean).join(' · ') || null };
};

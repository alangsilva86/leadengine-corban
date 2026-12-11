import { Prisma } from '@prisma/client';

/**
 * Etapa em que a ligação parou, pelo resultado da Vox e pelo que o roteiro anotou.
 *
 * Os roteiros da conta anotam a resposta do cliente em `confirmou_interesse` ("Sim", "Não tem interesse", "Falha")
 * e a caixa postal em `caixa_postal` ("Sim"); as duas variáveis voltam no `call_data` do histórico. Ligação atendida
 * sem `confirmou_interesse` é a de quem desligou antes de a pergunta terminar (ou de um roteiro que não anota).
 *
 * A mesma regra existe duas vezes, em TypeScript (lista ao vivo) e em SQL (estatísticas): mude as duas juntas.
 */
export const STAGES = ['not_answered', 'voicemail', 'hung_up', 'no_response', 'refused', 'accepted', 'answered'] as const;
export type CallStage = (typeof STAGES)[number];

const ANSWERED = 'Call_Answered';
const VOICEMAIL = 'AMD';
const fold = (value: unknown) => (typeof value === 'string' ? value.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase() : '');

export function callStage(completionCode: string | null | undefined, variables: Record<string, unknown> | null | undefined): CallStage {
  if (completionCode === VOICEMAIL || fold(variables?.caixa_postal) === 'sim') return 'voicemail';
  if (completionCode !== ANSWERED) return 'not_answered';
  const answer = fold(variables?.confirmou_interesse);
  if (!answer) return 'hung_up';
  if (answer === 'sim') return 'accepted';
  if (answer === 'falha') return 'no_response';
  if (answer.startsWith('nao')) return 'refused';
  return 'answered';
}

/** `c` é o alias de voximplant_calls. Sem unaccent no banco: "não" e "nao" são tratados nos dois jeitos. */
export const stageSql = Prisma.sql`CASE
  WHEN c."completionCode" = ${VOICEMAIL} OR lower(btrim(c."variables"->>'caixa_postal')) = 'sim' THEN 'voicemail'
  WHEN c."completionCode" IS DISTINCT FROM ${ANSWERED} THEN 'not_answered'
  WHEN COALESCE(btrim(c."variables"->>'confirmou_interesse'), '') = '' THEN 'hung_up'
  WHEN lower(btrim(c."variables"->>'confirmou_interesse')) = 'sim' THEN 'accepted'
  WHEN lower(btrim(c."variables"->>'confirmou_interesse')) = 'falha' THEN 'no_response'
  WHEN lower(btrim(c."variables"->>'confirmou_interesse')) LIKE 'nao%'
    OR lower(btrim(c."variables"->>'confirmou_interesse')) LIKE 'não%' THEN 'refused'
  ELSE 'answered'
END`;

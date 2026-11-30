/**
 * Motivos de perda do lead — a mesma lista no Inbox, no CRM e na integração com o Margens
 * (`LossReasonCode` em apps/api/src/services/integrations/margens/contract.ts).
 *
 * `Lead.lostReason` guarda o CÓDIGO. O texto livre que o atendente escrever fica na atividade do lead e no
 * motivo de fechamento do ticket, nunca no lugar do código.
 */

export const LOSS_REASON_CODES = [
  'sem_interesse',
  'orcamento',
  'concorrencia',
  'documentacao',
  'numero_errado',
  'sem_margem',
  'falecido',
  'outro',
] as const;

export type LossReasonCode = (typeof LOSS_REASON_CODES)[number];

/** Rótulos exibidos na interface (pt-BR). */
export const LOSS_REASON_LABELS: Record<LossReasonCode, string> = {
  sem_interesse: 'Sem interesse',
  orcamento: 'Sem orçamento disponível',
  concorrencia: 'Fechou com a concorrência',
  documentacao: 'Documentação incompleta',
  numero_errado: 'Número errado',
  sem_margem: 'Sem margem disponível',
  falecido: 'Falecido',
  outro: 'Outro',
};

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const CODE_BY_NORMALIZED = new Map<string, LossReasonCode>([
  ...LOSS_REASON_CODES.map((code) => [normalize(code), code] as const),
  ...LOSS_REASON_CODES.map((code) => [normalize(LOSS_REASON_LABELS[code]), code] as const),
]);

/** Separadores que o Inbox usa entre o rótulo e a observação ("Sem interesse — já contratou"). */
const NOTE_SEPARATOR = /\s+[—–-]\s+|\s*:\s+/;

/**
 * Lê um motivo de perda: aceita o código (`numero_errado`), o rótulo ("Número errado") e a forma que o Inbox envia
 * hoje, rótulo + observação ("Número errado — atendeu outra pessoa"). Devolve `null` para texto livre.
 */
export const parseLossReason = (value: unknown): LossReasonCode | null => {
  if (typeof value !== 'string') return null;
  const whole = CODE_BY_NORMALIZED.get(normalize(value));
  if (whole) return whole;
  const [head] = value.split(NOTE_SEPARATOR);
  return (head !== undefined && head !== value ? CODE_BY_NORMALIZED.get(normalize(head)) : undefined) ?? null;
};

export const isLossReasonCode = (value: unknown): value is LossReasonCode =>
  typeof value === 'string' && (LOSS_REASON_CODES as readonly string[]).includes(value);

export const getLossReasonLabel = (code: LossReasonCode): string => LOSS_REASON_LABELS[code];

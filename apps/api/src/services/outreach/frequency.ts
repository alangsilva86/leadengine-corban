/**
 * Checagem 6: frequência por contato.
 *
 * Considera as mensagens iniciadas pela empresa (FIRST_CONTACT_SENT / REENGAGEMENT_SENT) desde a última mensagem
 * recebida do contato — ou seja, as que ficaram sem resposta. Um "ciclo" é uma sequência dessas mensagens com
 * intervalos menores que a pausa (90 dias):
 *   * 1 sem resposta no ciclo → o único lembrete só sai ≥ 72 h depois dela;
 *   * 2 (maxUnanswered) sem resposta → pausa de 90 dias contados da última.
 * Passada a pausa, um novo ciclo começa (contato de novo + 1 lembrete).
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type FrequencyLimits = { followUpHours: number; cooldownDays: number; maxUnanswered: number };

export type FrequencyEvaluation =
  | { ok: true; unansweredInCycle: number }
  | { ok: false; code: 'CONTACT_FOLLOW_UP_TOO_SOON'; retryAt: Date; unansweredInCycle: number }
  | { ok: false; code: 'CONTACT_COOLDOWN'; until: Date; unansweredInCycle: number };

export const evaluateContactFrequency = ({
  now,
  unansweredSends,
  limits,
}: {
  now: Date;
  /** Datas dos envios iniciados pela empresa desde a última mensagem recebida (qualquer ordem). */
  unansweredSends: readonly Date[];
  limits: FrequencyLimits;
}): FrequencyEvaluation => {
  const sends = [...unansweredSends].map((date) => date.getTime()).sort((a, b) => a - b);
  const last = sends[sends.length - 1];
  if (last === undefined) {
    return { ok: true, unansweredInCycle: 0 };
  }
  const cooldownMs = limits.cooldownDays * DAY_MS;
  if (now.getTime() - last >= cooldownMs) {
    return { ok: true, unansweredInCycle: 0 };
  }

  let streak = 1;
  for (let index = sends.length - 1; index > 0; index -= 1) {
    const current = sends[index] ?? 0;
    const previous = sends[index - 1] ?? 0;
    if (current - previous >= cooldownMs) break;
    streak += 1;
  }

  if (streak >= limits.maxUnanswered) {
    return { ok: false, code: 'CONTACT_COOLDOWN', until: new Date(last + cooldownMs), unansweredInCycle: streak };
  }

  const retryAt = last + limits.followUpHours * HOUR_MS;
  if (now.getTime() < retryAt) {
    return { ok: false, code: 'CONTACT_FOLLOW_UP_TOO_SOON', retryAt: new Date(retryAt), unansweredInCycle: streak };
  }
  return { ok: true, unansweredInCycle: streak };
};

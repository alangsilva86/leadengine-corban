import { Prisma } from '@prisma/client';

import { prisma } from '../../../lib/prisma';
import type { CampaignFamily } from './client';
import { STAGES, stageSql } from './stage';

/** Dias do painel no fuso da operação. */
const TIME_ZONE = 'America/Sao_Paulo';
const ANSWERED = 'Call_Answered';
const VOICEMAIL = 'AMD';

export type VoxStatsQuery = {
  tenantId: string;
  from: Date;
  to: Date;
  campaign?: { family: CampaignFamily; id: number };
};

type TotalsRow = {
  calls: number; answered: number; voicemail: number; success: number; pending_cost: number; phones: number;
  cost_micros: bigint; duration_seconds: bigint; answered_seconds: bigint;
};
type GroupRow = { calls: number; answered: number; cost_micros: bigint };
type StageRow = { stage: string; calls: number; cost_micros: bigint; median_seconds: number | null };
type HourRow = { hour: number; calls: number; answered: number; accepted: number };
type AttemptRow = { attempt: number | null; calls: number; answered: number; accepted: number };

const num = (value: bigint | number | null | undefined): number => Number(value ?? 0);
const groupView = (row: GroupRow) => ({ calls: row.calls, answered: row.answered, costMicros: num(row.cost_micros) });

/** Estatísticas do período a partir das ligações sincronizadas (todas as tentativas de saída). */
export async function voximplantStats({ tenantId, from, to, campaign }: VoxStatsQuery) {
  const where = Prisma.sql`c."tenantId" = ${tenantId} AND c."startedAt" >= ${from} AND c."startedAt" < ${to}${
    campaign ? Prisma.sql` AND c."campaignFamily" = ${campaign.family} AND c."campaignId" = ${campaign.id}` : Prisma.empty
  }`;
  const groupColumns = Prisma.sql`
    COUNT(*)::int AS calls,
    (COUNT(*) FILTER (WHERE c."completionCode" = ${ANSWERED}))::int AS answered,
    COALESCE(SUM(c."costMicros"), 0)::bigint AS cost_micros
  `;
  const localDay = Prisma.sql`to_char((c."startedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${TIME_ZONE}, 'YYYY-MM-DD')`;

  const localHour = Prisma.sql`EXTRACT(HOUR FROM (c."startedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${TIME_ZONE})::int`;
  const acceptedCount = Prisma.sql`(COUNT(*) FILTER (WHERE ${stageSql} = 'accepted'))::int`;

  const [[totals], byDay, byResult, byCampaign, byStage, byHour, byAttempt] = await Promise.all([
    prisma.$queryRaw<TotalsRow[]>`
      SELECT
        COUNT(*)::int AS calls,
        (COUNT(*) FILTER (WHERE c."completionCode" = ${ANSWERED}))::int AS answered,
        (COUNT(*) FILTER (WHERE c."completionCode" = ${VOICEMAIL}))::int AS voicemail,
        (COUNT(*) FILTER (WHERE c."scenarioSuccess"))::int AS success,
        (COUNT(*) FILTER (WHERE c."processing" OR c."costMicros" IS NULL))::int AS pending_cost,
        COUNT(DISTINCT c."phone")::int AS phones,
        COALESCE(SUM(c."costMicros"), 0)::bigint AS cost_micros,
        COALESCE(SUM(c."durationSeconds"), 0)::bigint AS duration_seconds,
        COALESCE(SUM(c."durationSeconds") FILTER (WHERE c."completionCode" = ${ANSWERED}), 0)::bigint AS answered_seconds
      FROM "voximplant_calls" c WHERE ${where}
    `,
    prisma.$queryRaw<(GroupRow & { day: string })[]>`
      SELECT ${localDay} AS day, ${groupColumns}
      FROM "voximplant_calls" c WHERE ${where}
      GROUP BY 1 ORDER BY 1
    `,
    prisma.$queryRaw<(GroupRow & { code: string | null })[]>`
      SELECT c."completionCode" AS code, ${groupColumns}
      FROM "voximplant_calls" c WHERE ${where}
      GROUP BY 1 ORDER BY calls DESC
    `,
    prisma.$queryRaw<(GroupRow & { family: string | null; id: number | null; title: string | null; status: string | null })[]>`
      SELECT c."campaignFamily" AS family, c."campaignId" AS id, MAX(k."title") AS title, MAX(k."status") AS status,
        ${groupColumns}
      FROM "voximplant_calls" c
      LEFT JOIN "voximplant_campaigns" k
        ON k."tenantId" = c."tenantId" AND k."family" = c."campaignFamily" AND k."id" = c."campaignId"
      WHERE ${where}
      GROUP BY 1, 2 ORDER BY calls DESC LIMIT 25
    `,
    // Onde cada ligação parou (stage.ts) e quanto durou até ali: a mediana de quem desligou mostra em que ponto da fala.
    prisma.$queryRaw<StageRow[]>`
      SELECT ${stageSql} AS stage, COUNT(*)::int AS calls, COALESCE(SUM(c."costMicros"), 0)::bigint AS cost_micros,
        (percentile_cont(0.5) WITHIN GROUP (ORDER BY c."durationSeconds"))::float8 AS median_seconds
      FROM "voximplant_calls" c WHERE ${where}
      GROUP BY 1
    `,
    // Melhor horário para ligar: atendimento e aceite por hora local.
    prisma.$queryRaw<HourRow[]>`
      SELECT ${localHour} AS hour, COUNT(*)::int AS calls,
        (COUNT(*) FILTER (WHERE c."completionCode" = ${ANSWERED}))::int AS answered, ${acceptedCount} AS accepted
      FROM "voximplant_calls" c WHERE ${where}
      GROUP BY 1 ORDER BY 1
    `,
    // Vale a pena tentar de novo? Atendimento por número da tentativa.
    prisma.$queryRaw<AttemptRow[]>`
      SELECT c."attempt" AS attempt, COUNT(*)::int AS calls,
        (COUNT(*) FILTER (WHERE c."completionCode" = ${ANSWERED}))::int AS answered, ${acceptedCount} AS accepted
      FROM "voximplant_calls" c WHERE ${where}
      GROUP BY 1 ORDER BY 1 NULLS LAST LIMIT 10
    `,
  ]);

  const calls = totals?.calls ?? 0;
  const answered = totals?.answered ?? 0;
  const costMicros = num(totals?.cost_micros);
  return {
    totals: {
      calls,
      answered,
      voicemail: totals?.voicemail ?? 0,
      scenarioSuccess: totals?.success ?? 0,
      uniquePhones: totals?.phones ?? 0,
      pendingCost: totals?.pending_cost ?? 0,
      costMicros,
      durationSeconds: num(totals?.duration_seconds),
      answerRate: calls ? answered / calls : null,
      avgAnsweredSeconds: answered ? num(totals?.answered_seconds) / answered : null,
      costPerAnsweredMicros: answered ? Math.round(costMicros / answered) : null,
    },
    byDay: byDay.map((row) => ({ day: row.day, ...groupView(row) })),
    byResult: byResult.map((row) => ({ code: row.code, ...groupView(row) })),
    byCampaign: byCampaign.map((row) => ({
      family: row.family, id: row.id, title: row.title, status: row.status, ...groupView(row),
    })),
    // Sempre na ordem da ligação, com as etapas sem ligações em zero.
    byStage: STAGES.map((stage) => {
      const row = byStage.find((item) => item.stage === stage);
      return {
        stage, calls: row?.calls ?? 0, costMicros: num(row?.cost_micros),
        medianSeconds: row?.median_seconds === null || row?.median_seconds === undefined ? null : Math.round(row.median_seconds),
      };
    }),
    byHour: byHour.map((row) => ({ hour: row.hour, calls: row.calls, answered: row.answered, accepted: row.accepted })),
    byAttempt: byAttempt.map((row) => ({ attempt: row.attempt, calls: row.calls, answered: row.answered, accepted: row.accepted })),
  };
}

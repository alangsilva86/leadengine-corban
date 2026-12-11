import { z } from 'zod';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { HandledError } from '../../../utils/http-validation';
import { audienceSourceSchema, audienceTable, resolveAudience, TIME_ZONE } from './audience';
import type { LegacyProperty, VoximplantClient } from './client';
import { buildXlsx } from './xlsx';

/**
 * Criação de campanha no modelo antigo da Vox (outbound), o que a conta usa e o painel da Kit deixa criar:
 *   createCampaign → uploadCallList (.xlsx) → getMatchData → setMatchedProperties → startCampaign.
 * O discador novo (v3) recusa criar enquanto `available_lines_count` for 0, e nesta conta ele fica em 0 por causa das
 * campanhas antigas permanentes; o modelo antigo limita só pelo total de linhas.
 * A janela de horário vale no horário local de cada contato, dado pela coluna `UTC` (sem ela a Vox liga 24h): por isso
 * todo contato recebe UTC = America/Sao_Paulo. O fuso da campanha (o do usuário de API) só muda as datas de início.
 * Falha antes de iniciar apaga a campanha (não sobra campanha vazia na Vox); falha ao iniciar deixa o rascunho.
 */

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use o formato HH:MM.');

export const campaignDraftSchema = z.object({
  revision: z.uuid(),
  title: z.string().trim().min(3, 'Dê um nome com pelo menos 3 letras.').max(100),
  scenarioId: z.number().int().positive(),
  phoneNumberId: z.number().int().positive(),
  maxLines: z.number().int().min(1).max(100),
  workingTime: z.object({ start: time, end: time }).refine(({ start, end }) => start < end, 'O horário final precisa ser depois do inicial.'),
  attempts: z.object({ max: z.number().int().min(1).max(5), intervalMinutes: z.number().int().min(10).max(1_440) }),
  launch: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('draft') }),
    z.object({ mode: z.literal('now') }),
    z.object({ mode: z.literal('schedule'), at: z.iso.datetime({ offset: true }) }),
  ]),
  source: audienceSourceSchema,
});
export type CampaignDraft = z.infer<typeof campaignDraftSchema>;

/** "yyyy-MM-dd HH:mm:ss" no fuso da campanha (as datas do modelo antigo são locais à campanha). */
export function voxDate(value: Date, timeZone: string) {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(value);
  } catch {
    return value.toISOString().slice(0, 19).replace('T', ' ');
  }
}

const failed = (step: string, campaignId: number | null, cause: unknown, kept: boolean) => {
  const base = cause instanceof HandledError ? cause : null;
  // Mantém o motivo da Vox (código e texto) para a tela e o log.
  const vox = base?.details && typeof base.details === 'object' ? base.details as { voxCode?: unknown; voxMessage?: unknown } : {};
  return new HandledError({
    status: base?.status ?? 502,
    code: base?.code ?? 'VOX_CAMPAIGN_CREATE_FAILED',
    message: kept
      ? `${base?.message ?? 'A Vox não concluiu a operação.'} A campanha ficou salva como rascunho na Vox.`
      : base?.message ?? 'A Vox não conseguiu criar a campanha. Nada foi criado; tente novamente.',
    details: { step, campaignId: kept ? campaignId : null, voxCode: vox.voxCode ?? null, voxMessage: vox.voxMessage ?? null },
  });
};

export async function createVoxCampaign(client: VoximplantClient, tenantId: string, draft: CampaignDraft, now = new Date()) {
  if (draft.launch.mode === 'schedule' && Date.parse(draft.launch.at) <= now.getTime() + 60_000) {
    throw new HandledError({ status: 400, code: 'VOX_SCHEDULE_IN_PAST', message: 'Escolha um horário de início no futuro.' });
  }

  const { lines } = await client.getAccount();
  if (draft.maxLines > lines.max) {
    throw new HandledError({
      status: 409, code: 'VOX_TOO_MANY_LINES',
      message: `A conta tem ${lines.max} ${lines.max === 1 ? 'linha' : 'linhas'}. Escolha no máximo ${lines.max} ligações ao mesmo tempo.`,
      details: { lines },
    });
  }

  const audience = await resolveAudience(tenantId, draft.source, now);
  if (audience.contacts.length === 0) {
    throw new HandledError({
      status: 422, code: 'VOX_AUDIENCE_EMPTY', message: 'Nenhum contato pode ser chamado com esta seleção.', details: { counts: audience.counts },
    });
  }

  const startAt = draft.launch.mode === 'schedule' ? new Date(draft.launch.at) : null;
  const fields = (timeZone: string): Record<string, string> => ({
    title: draft.title,
    scenario_id: String(draft.scenarioId),
    phone_number_id: String(draft.phoneNumberId),
    max_lines: String(draft.maxLines),
    max_attempts: String(draft.attempts.max),
    interval: String(draft.attempts.intervalMinutes),
    time_start: `${draft.workingTime.start}:00`,
    time_end: `${draft.workingTime.end}:00`,
    region_enabled: '0',
    ...(startAt ? { date_start: voxDate(startAt, timeZone) } : {}),
  });

  let campaignId: number | null = null;
  let step = 'create';
  try {
    const created = await client.createLegacyCampaign(fields('UTC'));
    campaignId = created.id;
    // O fuso da campanha vem do perfil do usuário de API; só se for outro, reenvia a data de início nesse fuso.
    if (startAt && created.timezone !== 'UTC') await client.updateLegacyCampaign(campaignId, fields(created.timezone));

    step = 'contacts';
    const table = audienceTable(audience);
    const { listId } = await client.uploadLegacyCallList(campaignId, buildXlsx(table));
    const { headers, keys } = await client.legacyMatchData(listId);
    const accepted = new Set(keys);
    const derived = new Set(audience.derived);
    const skipped: string[] = [];
    const properties: LegacyProperty[] = headers.map((header, index) => {
      const key = header.trim();
      if (key === 'phone' || accepted.has(key)) return { key, value: index, fromXLS: true, label: '', skip: false };
      if (key && !derived.has(key)) skipped.push(key);
      return { key: '', value: index, fromXLS: true, label: '', skip: true };
    });
    if (!properties.some((property) => property.key === 'phone')) {
      throw new HandledError({ status: 502, code: 'VOX_INVALID_RESPONSE', message: 'A Vox não reconheceu a coluna de telefone da lista.' });
    }
    properties.push({ key: 'UTC', value: TIME_ZONE, fromXLS: false, label: '', skip: false });
    await client.setLegacyMatchedProperties(listId, properties);

    let status = created.status;
    const warnings: string[] = [];
    if (draft.launch.mode === 'draft') {
      // Rascunho não inicia, mas o preparo (que não disca) já avisa o que impediria iniciar depois.
      step = 'prepare';
      const problems = await client.prepareLegacyCampaign(campaignId, listId).catch(() => []);
      warnings.push(...problems.map((problem) => problem.message));
    } else {
      step = 'launch';
      ({ status } = await client.startLegacyCampaign(campaignId, listId));
    }

    await prisma.voximplantCampaign.upsert({
      where: { tenantId_family_id: { tenantId, family: 'automated', id: campaignId } },
      create: { tenantId, family: 'automated', id: campaignId, title: draft.title, status },
      update: { title: draft.title, status },
    }).catch(() => undefined);
    return { campaign: { id: campaignId, family: 'automated' as const, status }, audience: audience.counts, skippedVariables: skipped, warnings };
  } catch (error) {
    const kept = campaignId !== null && step === 'launch';
    const reason = error instanceof HandledError && error.details && typeof error.details === 'object'
      ? error.details as { voxCode?: unknown; voxMessage?: unknown } : {};
    logger.warn('integrations.voximplant.campaign.create_failed', {
      tenantId, step, campaignId, kept, code: error instanceof HandledError ? error.code : null,
      voxCode: reason.voxCode ?? null, voxMessage: reason.voxMessage ?? null,
    });
    if (campaignId !== null && !kept) {
      await client.deleteLegacyCampaign(campaignId).catch((cleanupError: unknown) => {
        logger.warn('integrations.voximplant.campaign.cleanup_failed', {
          tenantId, campaignId, errorName: cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
        });
      });
    }
    throw failed(step, campaignId, error, kept);
  }
}

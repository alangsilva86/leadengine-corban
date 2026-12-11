import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { HandledError } from '../../../utils/http-validation';
import { audienceCsv, audienceSourceSchema, resolveAudience } from './audience';
import type { VoximplantClient } from './client';

/**
 * Criação de campanha no discador atual da Vox (v3), na ordem do próprio painel da Kit:
 *   create → uploadContacts → getMatchData → setMatchedProperties → (start | schedule) → publishList.
 * A lista só é publicada depois de iniciar/agendar: publicar é o que coloca os contatos para discar.
 * Falha antes de iniciar apaga o rascunho (não sobra campanha vazia na Vox); falha ao iniciar deixa o rascunho.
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

const voxDate = (value: Date) => value.toISOString().slice(0, 19).replace('T', ' ');

const failed = (step: string, campaignId: number | null, cause: unknown, kept: boolean) => {
  const base = cause instanceof HandledError ? cause : null;
  return new HandledError({
    status: base?.status ?? 502,
    code: base?.code ?? 'VOX_CAMPAIGN_CREATE_FAILED',
    message: kept
      ? `${base?.message ?? 'A Vox não concluiu a operação.'} A campanha ficou salva como rascunho na Vox.`
      : base?.message ?? 'A Vox não conseguiu criar a campanha. Nada foi criado; tente novamente.',
    details: { step, campaignId: kept ? campaignId : null },
  });
};

export async function createVoxCampaign(client: VoximplantClient, tenantId: string, draft: CampaignDraft, now = new Date()) {
  if (draft.launch.mode === 'schedule' && Date.parse(draft.launch.at) <= now.getTime() + 60_000) {
    throw new HandledError({ status: 400, code: 'VOX_SCHEDULE_IN_PAST', message: 'Escolha um horário de início no futuro.' });
  }

  const { lines } = await client.getAccount();
  if (lines.available < draft.maxLines) {
    throw new HandledError({
      status: 409, code: 'VOX_NO_LINES',
      message: lines.available === 0
        ? `Todas as ${lines.max} linhas da conta estão em uso. Pause ou conclua uma campanha para liberar linhas.`
        : `Só há ${lines.available} de ${lines.max} linhas livres. Diminua as ligações simultâneas.`,
      details: { lines },
    });
  }

  const audience = await resolveAudience(tenantId, draft.source, now);
  if (audience.contacts.length === 0) {
    throw new HandledError({
      status: 422, code: 'VOX_AUDIENCE_EMPTY', message: 'Nenhum contato pode ser chamado com esta seleção.', details: { counts: audience.counts },
    });
  }

  let campaignId: number | null = null;
  let step = 'create';
  try {
    const created = await client.createCampaign({
      title: draft.title,
      type: 'automated',
      scenario_id: String(draft.scenarioId),
      max_lines: String(draft.maxLines),
      max_attempts: '140',
      region: 'south_america',
      task_priority_strategy: 'repeated_attempts',
      dialing_strategy: JSON.stringify([{
        id: randomUUID(), key: 'phone1', name: 'Telefone', dial_up_time_sec: 40,
        interval_min: Array.from({ length: draft.attempts.max - 1 }, () => draft.attempts.intervalMinutes),
        max_attempts: draft.attempts.max,
      }]),
      working_time: JSON.stringify([draft.workingTime.start, draft.workingTime.end]),
      phone_numbers: JSON.stringify({ phone_number_ids: [draft.phoneNumberId] }),
      supervisors: '[]',
      dnc_list_ids: '[]',
      ...(draft.launch.mode === 'schedule' ? { planned_date_start: voxDate(new Date(draft.launch.at)) } : {}),
    });
    campaignId = created.id;

    step = 'contacts';
    const { csv, columns } = audienceCsv(audience);
    const { listId } = await client.uploadContacts(campaignId, csv);
    const { headers } = await client.matchData(listId);
    const index = (name: string) => {
      const position = headers.findIndex((header) => header.trim().toLowerCase() === name.toLowerCase());
      if (position < 0) throw new HandledError({ status: 502, code: 'VOX_INVALID_RESPONSE', message: 'A Vox não reconheceu as colunas da lista.' });
      return position;
    };
    await client.setMatchedProperties(listId, columns.map((column) => ({
      key: column === 'phone' ? 'phone1' : column, label: column === 'phone' ? 'Telefone' : column, value: index(column),
    })));

    let status = created.status;
    if (draft.launch.mode !== 'draft') {
      step = 'launch';
      ({ status } = await client.launchCampaign(campaignId, draft.launch.mode === 'now' ? 'start' : 'schedule'));
      step = 'publish';
      await client.publishList(campaignId, listId);
    }

    await prisma.voximplantCampaign.upsert({
      where: { tenantId_family_id: { tenantId, family: 'dialer', id: campaignId } },
      create: { tenantId, family: 'dialer', id: campaignId, title: draft.title, status },
      update: { title: draft.title, status },
    }).catch(() => undefined);
    return { campaign: { id: campaignId, status }, audience: audience.counts };
  } catch (error) {
    const kept = campaignId !== null && (step === 'launch' || step === 'publish');
    if (campaignId !== null && !kept) {
      await client.deleteCampaign(campaignId).catch((cleanupError: unknown) => {
        logger.warn('integrations.voximplant.campaign.cleanup_failed', {
          tenantId, campaignId, errorName: cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
        });
      });
    }
    throw failed(step, campaignId, error, kept);
  }
}

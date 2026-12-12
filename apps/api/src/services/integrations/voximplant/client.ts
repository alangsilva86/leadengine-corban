import { z } from 'zod';

import { logger } from '../../../config/logger';
import { HandledError } from '../../../utils/http-validation';
import { callStage } from './stage';

export const campaignFamily = z.enum(['dialer', 'automated', 'agent']);
export const campaignAction = z.enum(['start', 'pause', 'resume']);
export type CampaignFamily = z.infer<typeof campaignFamily>;
type CampaignAction = z.infer<typeof campaignAction>;

const officialHostname = /^kitapi(?:-(br|eu|us|kz|ru|ru2))?\.voximplant\.com$/;
const REGIONS = 'br|eu|us|kz|ru|ru2';
/** Tira protocolo e caminho do que a pessoa colou ("https://kitapi-br.voximplant.com/api/…"). */
const bareHost = (value: string) => value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/, 1)[0]!.replace(/\.$/, '');
// A Kit mostra três endereços na mesma tela (API, canais personalizados e CTI); os dois últimos são da mesma região.
const apiHost = z.string().max(300)
  .transform((value) => bareHost(value).replace(new RegExp(`^kit-(?:im|cti)-(${REGIONS})\\.voximplant\\.com$`), 'kitapi-$1.voximplant.com'))
  .pipe(z.string().min(1, 'Informe o servidor da API.')
    .regex(officialHostname, 'Use o servidor da API mostrado na Kit, por exemplo kitapi-br.voximplant.com.'));

// O nome da conta é o subdomínio da Kit: aceita "fator", "fator.kit.voximplant.com" ou o endereço do painel.
const accountName = z.string().max(300)
  .transform((value) => {
    const host = bareHost(value);
    return host.endsWith('.voximplant.com') ? host.split('.', 1)[0]! : value.trim();
  })
  .pipe(z.string().min(1, 'Informe o nome da conta.').max(253)
    .regex(/^[a-zA-Z0-9_.-]+$/, 'Use o nome da conta como aparece na Kit (por exemplo, fator), sem espaços nem acentos.'));

export const credentialsSchema = z.object({
  apiHost,
  accountName,
  token: z.string().transform((value) => value.trim().replace(/^bearer\s+/i, ''))
    .pipe(z.string().min(1, 'Cole o token de API.').max(4096).regex(/^\S+$/, 'O token não pode ter espaços: copie-o de novo da Kit.')),
});
type Credentials = z.infer<typeof credentialsSchema>;

const campaignRecord = z.object({
  id: z.number().int().positive(),
  title: z.string(),
  status: z.string(),
  type: z.string().nullish(),
  scenario_id: z.number().int().nullish(),
});

const callRecord = z.object({
  id: z.number().int().positive(),
  datetime_start: z.string(),
  phone_b: z.string().nullish(),
  duration: z.number().nonnegative().nullish(),
  completion_code: z.string().nullish(),
  processing: z.boolean().nullish(),
  call_cost: z.unknown(),
  attempt_num: z.number().int().nullish(),
  call_status: z.boolean().nullish(),
  campaign_id: z.number().int().nullish(),
  dialer_campaign_id: z.number().int().nullish(),
  agent_campaign_id: z.number().int().nullish(),
  dialing_time: z.number().nonnegative().nullish(),
  hangup_initiator: z.string().nullish(),
  call_data: z.unknown().optional(),
});

const failureResult = z.object({ code: z.number().int().optional(), error: z.string().optional() }).passthrough();

/** Recusas de negócio da Vox que a tela explica ao usuário. */
const KNOWN_REJECTIONS: Record<number, [code: string, message: string]> = {
  614: ['NO_LINES', 'Todas as linhas da conta estão em uso. Pause ou conclua uma campanha para liberar linhas.'],
  635: ['NAME_EXISTS', 'Já existe um item com esse nome na Vox. Escolha outro nome.'],
  773: ['NOT_FOUND', 'A Vox não encontrou a campanha.'],
  // "Public scenario version differs from parent of this version": publicaram outra versão depois que o rascunho nasceu.
  1930: ['SCENARIO_PUBLIC_CHANGED', 'A versão publicada deste roteiro mudou na Vox depois que o rascunho foi criado (alguém publicou por lá). '
    + 'Atualize o rascunho para a versão publicada e refaça as alterações, ou publique este rascunho por cima.'],
};

/**
 * Problemas que o preparo da lista (outbound/initPreparationProcess) aponta e que impedem iniciar a campanha. Os textos
 * seguem as traduções do próprio painel da Kit.
 */
const PREPARATION_PROBLEMS: Record<number, string> = {
  781: 'O número que faz as ligações não tem transferência configurada na Vox (para onde vai quem liga de volta). '
    + 'Na Kit, em Números, ligue esse número a um roteiro ou a um número de transferência e inicie a campanha de novo.',
  782: 'As colunas da lista não batem com as variáveis do roteiro.',
};

const preparationRecord = z.object({
  campaign: legacyCampaignShape().nullish(),
  status_data: z.object({
    status: z.string().nullish(),
    errors: z.array(z.object({ code: z.number().int().nullish(), message: z.string().nullish(), level: z.string().nullish() }).passthrough()).nullish(),
  }).passthrough().nullish(),
}).passthrough();

/** Registra a recusa com o método da Vox e o motivo que ela deu (texto da Vox, sem dados da requisição). */
function logged<T extends { code?: string; details?: unknown }>(error: T, method: string, httpStatus: number, payload?: unknown): T {
  const details = (error.details ?? {}) as { voxCode?: unknown; voxMessage?: unknown };
  // Erro HTTP fora do formato habitual: a Vox costuma mandar o motivo em `message`.
  const raw = (payload as { message?: unknown } | null | undefined)?.message;
  logger.warn('integrations.voximplant.refused', {
    method, httpStatus, code: error.code ?? null, voxCode: details.voxCode ?? null,
    voxMessage: details.voxMessage ?? (typeof raw === 'string' ? raw.slice(0, 200) : null),
  });
  return error;
}

function rejection(result: unknown) {
  const parsed = failureResult.safeParse(result);
  const voxCode = parsed.success ? parsed.data.code : undefined;
  const known = voxCode === undefined ? undefined : KNOWN_REJECTIONS[voxCode];
  if (known) return new HandledError({ status: 409, code: `VOX_${known[0]}`, message: known[1], details: { voxCode } });
  const voxMessage = parsed.success ? parsed.data.error?.slice(0, 200) ?? null : null;
  // Sem tradução, mostra o motivo da Vox (em inglês) para o usuário e o suporte saberem o que corrigir.
  return new HandledError({
    status: 409, code: 'VOX_REJECTED',
    message: voxMessage
      ? `A Vox não aceitou a operação: ${voxMessage}${voxCode === undefined ? '' : ` (código ${voxCode})`}.`
      : 'A Vox não aceitou a operação. Confira os dados e tente novamente.',
    details: { voxCode: voxCode ?? null, voxMessage },
  });
}

type RequestOptions = { query?: Record<string, string>; files?: Record<string, Blob>; timeoutMs?: number };

const resultEnvelope = z.object({
  success: z.boolean(),
  result: z.unknown(),
  _meta: z.object({ pageCount: z.number().int().nonnegative().optional(), cursor: z.string().nullish() }).optional(),
});

const families = {
  dialer: { search: '/api/v3/campaigns/search', callFilter: 'dialer_campaign_ids' },
  automated: { search: '/api/v2/outbound/searchCampaigns', callFilter: 'campaign_ids' },
  agent: { search: '/api/v3/agentCampaigns/searchCampaigns', callFilter: 'agent_campaign_ids' },
} as const;

const pauseStatuses: Record<CampaignFamily, string[]> = {
  dialer: ['ongoing', 'scheduled'],
  automated: ['started', 'processing'],
  agent: ['ongoing'],
};

function availableActions(family: CampaignFamily, status: string): CampaignAction[] {
  if (pauseStatuses[family].includes(status)) {
    return status === 'scheduled' && family === 'dialer' ? ['start', 'pause'] : ['pause'];
  }
  if (status === 'paused') return ['resume'];
  if (status === 'draft') return ['start'];
  return [];
}

const campaignView = (family: CampaignFamily, campaign: z.infer<typeof campaignRecord>) => ({
  id: campaign.id,
  name: campaign.title,
  status: campaign.status,
  scenarioId: campaign.scenario_id ?? null,
  kind: campaign.type ?? (family === 'agent' ? 'operator' : 'automated'),
  actions: availableActions(family, campaign.status),
});

function legacyCampaignShape() {
  return z.object({
    id: z.number().int().positive(),
    status: z.string(),
    timezone: z.string().nullish(),
  }).passthrough();
}
const legacyCampaignRecord = legacyCampaignShape();

/** Coluna da lista do modelo antigo: índice da coluna (fromXLS) ou valor fixo para todos (o fuso, em `UTC`). */
export type LegacyProperty = { key: string; value: number | string; fromXLS: boolean; label: string; skip: boolean };

const phoneRecord = z.object({
  id: z.number().int().positive(),
  phone_number: z.string(),
  label: z.string().nullish(),
  description: z.string().nullish(),
  can_be_used: z.boolean().nullish(),
  deactivated: z.boolean().nullish(),
  canceled: z.boolean().nullish(),
  deleted: z.boolean().nullish(),
});

const scenarioRecord = z.object({
  id: z.number().int().positive(),
  title: z.string(),
  last_publish_date: z.string().nullish(),
  has_draft: z.boolean().nullish(),
});

const scenarioDraftRecord = z.object({
  id: z.number().int().positive(),
  json_full: z.string(),
  is_different: z.boolean().nullish(),
  scenario_title: z.string().nullish(),
  public_version_id: z.number().int().nullish(),
});

/** "YYYY-MM-DD HH:MM:SS" (UTC) → ISO. */
function utcDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(`${value.replace(' ', 'T').slice(0, 19)}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const accountRecord = z.object({
  domain: z.object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    balance: z.union([z.number(), z.string()]).nullish(),
    max_lines_count: z.number().int().nonnegative().nullish(),
    available_lines_count: z.number().int().nullish(),
  }),
});

export function voxError(status: number, code: string, message: string, details?: Record<string, unknown>) {
  return new HandledError({ status, code: `VOX_${code}`, message, ...(details ? { details } : {}) });
}

const invalidResponse = () => voxError(502, 'INVALID_RESPONSE', 'A Vox retornou uma resposta inesperada.');

function responseError(status: number) {
  if (status === 401 || status === 403) {
    return voxError(403, 'ACCESS_DENIED', 'A Vox recusou o acesso. Confira a conta, o servidor e as permissões do token.');
  }
  if (status === 402) return voxError(409, 'BALANCE', 'Saldo insuficiente na Vox para realizar esta ação.');
  if (status === 404) return voxError(404, 'NOT_FOUND', 'A Vox não encontrou o recurso solicitado.');
  if (status === 409 || status === 422) {
    return voxError(409, 'REJECTED', 'A Vox não aceitou a operação. Atualize os dados e confira o estado da campanha.');
  }
  if (status === 429) return voxError(503, 'RATE_LIMIT', 'A Vox limitou as consultas. Aguarde alguns instantes.');
  return voxError(502, 'UNAVAILABLE', 'A Vox não conseguiu concluir a solicitação. Tente atualizar os dados.');
}

function decimalMicros(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(\+?\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!match) return null;
  const fraction = (match[2] ?? '').padEnd(7, '0');
  const amount = Number(match[1]) * 1_000_000 + Number(fraction.slice(0, 6)) + Number((fraction[6] ?? '0') >= '5');
  return Number.isSafeInteger(amount) ? amount : null;
}

function callCostMicros(call: z.infer<typeof callRecord>): number | null {
  if (call.processing) return null;
  const amount = decimalMicros(call.call_cost);
  if (amount !== null) return amount;

  let legs: unknown = call.call_cost;
  if (typeof legs === 'string') {
    try {
      legs = JSON.parse(legs);
    } catch {
      return null;
    }
  }
  const parsed = z.array(z.object({ cost: z.unknown() })).nonempty().safeParse(legs);
  if (!parsed.success) return null;

  let total = 0;
  for (const leg of parsed.data) {
    const cost = decimalMicros(leg.cost);
    if (cost === null) return null;
    total += cost;
  }
  return Number.isSafeInteger(total) ? total : null;
}

function startedAt(call: z.infer<typeof callRecord>): Date | null {
  // A Vox devolve "YYYY-MM-DD HH:MM:SS" em UTC.
  const date = new Date(call.datetime_start.replace(' ', 'T') + (/^\d{4}-\d{2}-\d{2}[ T][\d:.]+$/.test(call.datetime_start) ? 'Z' : ''));
  return Number.isNaN(date.getTime()) ? null : date;
}

function scenarioVariables(value: unknown): Record<string, unknown> | null {
  let data = value;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
}

function campaignOf(call: z.infer<typeof callRecord>): { family: CampaignFamily; id: number } | null {
  if (call.dialer_campaign_id) return { family: 'dialer', id: call.dialer_campaign_id };
  if (call.agent_campaign_id) return { family: 'agent', id: call.agent_campaign_id };
  if (call.campaign_id) return { family: 'automated', id: call.campaign_id };
  return null;
}

/** Ligação completa, para gravar no banco (inclui telefone e variáveis do roteiro). */
export type VoxCallRecord = {
  voxCallId: number;
  startedAt: Date;
  campaign: { family: CampaignFamily; id: number } | null;
  phone: string | null;
  attempt: number | null;
  durationSeconds: number;
  dialingSeconds: number | null;
  completionCode: string | null;
  scenarioSuccess: boolean;
  hangupInitiator: string | null;
  costMicros: number | null;
  processing: boolean;
  variables: Record<string, unknown> | null;
};

function callRecordFor(call: z.infer<typeof callRecord>): VoxCallRecord | null {
  const date = startedAt(call);
  if (!date) return null;
  const phone = call.phone_b?.replace(/\D/g, '') || null;
  return {
    voxCallId: call.id,
    startedAt: date,
    campaign: campaignOf(call),
    phone,
    attempt: call.attempt_num ?? null,
    durationSeconds: Math.round(call.duration ?? 0),
    dialingSeconds: call.dialing_time === null || call.dialing_time === undefined ? null : Math.round(call.dialing_time),
    completionCode: call.completion_code ?? null,
    scenarioSuccess: call.call_status === true,
    hangupInitiator: call.hangup_initiator ?? null,
    costMicros: callCostMicros(call),
    processing: call.processing === true,
    variables: scenarioVariables(call.call_data),
  };
}

function callView(call: z.infer<typeof callRecord>) {
  const date = startedAt(call);
  const digits = call.phone_b?.replace(/\D/g, '') ?? '';
  return {
    id: call.id,
    startedAt: date ? date.toISOString() : null,
    destination: digits.length > 4 ? `•••• ${digits.slice(-4)}` : null,
    durationSeconds: call.duration ?? null,
    result: call.completion_code ?? null,
    // Onde a ligação parou (não atendeu, caixa postal, desligou, não respondeu, recusou, aceitou).
    stage: callStage(call.completion_code, scenarioVariables(call.call_data)),
    attempt: call.attempt_num ?? null,
    hangupBy: call.hangup_initiator ?? null,
    processing: call.processing === true,
    costMicros: callCostMicros(call),
  };
}

type CampaignQuery = { family: CampaignFamily; page?: number; title?: string | undefined; id?: number };
type CallsQuery = {
  from: string;
  to: string;
  campaignId?: number | undefined;
  family?: CampaignFamily | undefined;
  cursor?: string | undefined;
};

export class VoximplantClient {
  constructor(private readonly credentials: Credentials, private readonly send: typeof fetch = fetch) {}

  private async request<T>(
    path: string, schema: z.ZodType<T>, fields: Record<string, string> = {}, options: RequestOptions = {},
  ) {
    const { query = {}, files, timeoutMs = 7_000 } = options;
    const { apiHost: host, accountName, token } = this.credentials;
    // Recheck the host before using persisted configuration for an outbound request.
    if (!officialHostname.test(host)) throw invalidResponse();
    const url = new URL(`https://${host}${path}`);
    url.search = new URLSearchParams({ domain: accountName, ...query }).toString();

    let body: URLSearchParams | FormData;
    if (files) {
      const form = new FormData();
      for (const [key, value] of Object.entries({ ...fields, access_token: token })) form.append(key, value);
      for (const [key, file] of Object.entries(files)) form.append(key, file, file instanceof File ? file.name : key);
      body = form;
    } else {
      body = new URLSearchParams({ ...fields, access_token: token });
    }

    let response: Response;
    try {
      response = await this.send(url, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw voxError(504, 'TIMEOUT', 'A Vox demorou para responder. Atualize os dados antes de repetir uma ação.');
      }
      throw responseError(502);
    }
    const payload: unknown = await response.json().catch(() => null);
    const envelope = resultEnvelope.safeParse(payload);
    if (!response.ok) {
      // Recusa de negócio (ex.: 422 "Exceeded the maximum number of lines") vem com o motivo no corpo.
      if (envelope.success && !envelope.data.success && response.status !== 401 && response.status !== 403) {
        throw logged(rejection(envelope.data.result), path, response.status);
      }
      throw logged(responseError(response.status), path, response.status, payload);
    }

    if (!envelope.success) throw invalidResponse();
    if (!envelope.data.success) throw logged(rejection(envelope.data.result), path, response.status);
    const result = schema.safeParse(envelope.data.result);
    if (!result.success) throw invalidResponse();
    return { data: result.data, meta: envelope.data._meta };
  }

  async getAccount() {
    const { data } = await this.request('/api/v3/account/getAccountInfo', accountRecord);
    const balance = data.domain.balance === null || data.domain.balance === undefined ? null : Number(data.domain.balance);
    return {
      currency: data.domain.currency,
      balance: Number.isFinite(balance) ? balance : null,
      lines: { max: data.domain.max_lines_count ?? 0, available: Math.max(0, data.domain.available_lines_count ?? 0) },
    };
  }

  async campaigns({ family, page = 1, title, id }: CampaignQuery) {
    const fields: Record<string, string> = {};
    if (title) fields.title = title;
    if (family === 'dialer') fields.type = JSON.stringify(['automated', 'operator']);
    if (id) fields[family === 'dialer' ? 'ids' : 'id'] = family === 'dialer' ? JSON.stringify([id]) : String(id);
    if (family === 'agent') fields.page = String(page);
    const query = { page: String(page), 'per-page': '20', sort: '-id' };
    const { data, meta } = await this.request(families[family].search, z.array(campaignRecord), fields, { query });
    return {
      items: data.map((campaign) => campaignView(family, campaign)),
      hasNext: meta?.pageCount === undefined ? data.length === 20 : page < meta.pageCount,
    };
  }

  async changeCampaign(family: CampaignFamily, id: number, action: CampaignAction, expectedStatus: string) {
    const { items } = await this.campaigns({ family, id });
    const campaign = items.find((item) => item.id === id);
    if (!campaign) throw responseError(404);
    if (campaign.status !== expectedStatus || !campaign.actions.includes(action)) {
      throw voxError(409, 'STATE_CHANGED', 'O estado da campanha mudou. Atualize a lista e tente novamente.');
    }

    const fields = { id: String(id) };
    if (family === 'dialer') {
      const { data } = await this.request(`/api/v3/campaigns/${action}`, campaignRecord, fields);
      if (data.id !== id) throw invalidResponse();
      // Como o painel da Kit: depois de iniciar, publica as listas em rascunho (é o que coloca os contatos para discar).
      if (action === 'start') {
        const lists = await this.draftListIds(id);
        if (lists.length) {
          await this.request('/api/v3/campaigns/publishList', z.unknown(), {
            campaign_id: String(id), campaign_list_ids: JSON.stringify(lists),
          }, { files: {}, timeoutMs: 30_000 });
        }
      }
      return { status: data.status };
    }
    if (family === 'automated') {
      // Iniciar só existe para rascunho (availableActions): uma campanha antiga concluída nunca é reiniciada daqui.
      if (action === 'start') return this.startLegacyCampaign(id);
      const path = { pause: '/api/v3/outbound/pauseCampaign', resume: '/api/v2/outbound/resumeCampaign' }[action];
      await this.request(path, z.literal(true), fields, { timeoutMs: 30_000 });
    } else {
      await this.request('/api/v3/agentCampaigns/setCampaignStatus', z.literal(true), {
        ...fields, status: action === 'pause' ? 'paused' : 'ongoing',
      });
    }
    // Legacy endpoints acknowledge the command without returning a campaign state.
    return { status: null };
  }

  async calls({ from, to, cursor, campaignId, family }: CallsQuery) {
    const formatDate = (value: string) => new Date(value).toISOString().slice(0, 19).replace('T', ' ');
    const fields: Record<string, string> = {
      from: formatDate(from), to: formatDate(to), call_direction: 'outgoing', limit: '50',
    };
    if (cursor) fields.cursor = cursor;
    if (campaignId && family) fields[families[family].callFilter] = JSON.stringify([campaignId]);
    const { data, meta } = await this.request('/api/v4/history/searchCalls', z.array(callRecord), fields);
    if (meta?.cursor && meta.cursor === cursor && data.length > 0) throw invalidResponse();
    return { items: data.map(callView), nextCursor: data.length > 0 ? meta?.cursor || null : null };
  }

  /** Uma página do histórico (todas as campanhas, só saída), já no formato de gravação. */
  async historyPage({ from, to, cursor }: { from: Date; to: Date; cursor?: string | null }) {
    const formatDate = (value: Date) => value.toISOString().slice(0, 19).replace('T', ' ');
    const fields: Record<string, string> = {
      from: formatDate(from), to: formatDate(to), call_direction: 'outgoing', limit: '50',
    };
    if (cursor) fields.cursor = cursor;
    const { data, meta } = await this.request('/api/v4/history/searchCalls', z.array(callRecord), fields);
    if (meta?.cursor && meta.cursor === cursor && data.length > 0) throw invalidResponse();
    const items = data.map(callRecordFor).filter((item): item is VoxCallRecord => item !== null);
    return { items, nextCursor: data.length > 0 ? meta?.cursor || null : null };
  }

  /* ------------------------------------------------------------------ Recursos para criar campanha */

  async phoneNumbers() {
    const { data } = await this.request('/api/v3/phone/searchNumbers', z.array(phoneRecord), {}, { query: { 'per-page': '100' } });
    return data.filter((phone) => phone.can_be_used !== false && !phone.deactivated && !phone.canceled && !phone.deleted)
      .map((phone) => ({ id: phone.id, number: phone.phone_number, label: phone.label || phone.description || null }));
  }

  async scenarios() {
    const { data } = await this.request('/api/v3/scenario/searchScenarios', z.array(scenarioRecord), {}, { query: { 'per-page': '100' } });
    return data.map((scenario) => ({
      id: scenario.id,
      title: scenario.title,
      publishedAt: utcDate(scenario.last_publish_date),
      hasDraft: scenario.has_draft === true,
    }));
  }

  /* ------------------------------------------------------------------ Roteiros */

  /** Catálogo de vozes da Vox (`VoiceList.<Provedor>` → nomes). */
  async ttsVoices() {
    const { data } = await this.request('/api/v3/helper/getTtsVoice', z.record(z.string(), z.unknown()));
    return data;
  }

  async scenarioDraft(scenarioId: number) {
    const { data } = await this.request('/api/v3/scenario/getScenarioDraft', scenarioDraftRecord, { scenario_id: String(scenarioId) });
    return {
      draftVersionId: data.id,
      title: data.scenario_title ?? null,
      json: data.json_full,
      hasUnpublishedChanges: data.is_different === true,
      publicVersionId: data.public_version_id ?? null,
    };
  }

  async scenarioInUse(scenarioId: number) {
    const { data } = await this.request('/api/v3/scenario/checkScenarioInUse', z.boolean(), { id: String(scenarioId) });
    return data;
  }

  async scenarioPublishedAt(scenarioId: number) {
    const { data } = await this.request('/api/v3/scenario/searchScenarios', z.array(scenarioRecord), { ids: JSON.stringify([scenarioId]) });
    const scenario = data.find((item) => item.id === scenarioId);
    return scenario ? utcDate(scenario.last_publish_date) : null;
  }

  async saveScenarioDraft(scenarioId: number, draftVersionId: number, json: string) {
    await this.request('/api/v3/scenario/saveScenarioDraft', z.object({ id: z.number().int() }).passthrough(), {
      scenario_id: String(scenarioId), version_id: String(draftVersionId), json_full: json,
    }, { timeoutMs: 15_000 });
  }

  /**
   * `force` publica mesmo quando a versão pública já não é a que deu origem ao rascunho (código 1930); é o que o editor
   * da Kit manda quando o usuário confirma publicar por cima.
   */
  async publishScenario(scenarioId: number, draftVersionId: number, force = false) {
    await this.request('/api/v3/scenario/publishDraft', z.object({ new_draft_id: z.number().int() }).passthrough(), {
      scenario_id: String(scenarioId), version_id: String(draftVersionId), ...(force ? { force: '1' } : {}),
    }, { timeoutMs: 15_000 });
  }

  /** Descarta o rascunho e recomeça da versão publicada ("atualizar para a última versão" no editor da Kit). */
  async revertScenarioDraft(draftVersionId: number) {
    await this.request('/api/v3/scenario/revertDraft', z.unknown(), { version_id: String(draftVersionId) }, { timeoutMs: 15_000 });
  }

  async copyScenario(scenarioId: number, title: string) {
    const { data } = await this.request('/api/v3/scenario/copyToFolder', z.object({ id: z.number().int().positive() }).passthrough(), {
      scenario_id: String(scenarioId), title,
    }, { timeoutMs: 15_000 });
    return { id: data.id };
  }

  /** Listas ainda não publicadas de uma campanha do discador novo (publicadas ao iniciar). */
  async draftListIds(campaignId: number) {
    const { data } = await this.request('/api/v3/campaigns/searchLists', z.array(z.object({ id: z.number().int(), status: z.string() }).passthrough()),
      { campaign_id: String(campaignId) });
    return data.filter((list) => list.status === 'draft').map((list) => list.id);
  }

  /* ------------------------------------------------------------------ Criar campanha (modelo antigo, outbound) */
  // É o modelo que a conta usa: o discador novo (v3) só cria com linha livre em available_lines_count, que fica em 0
  // enquanto houver campanhas antigas permanentes; o antigo limita só pelo total de linhas da conta.

  async createLegacyCampaign(fields: Record<string, string>) {
    const { data } = await this.request('/api/v2/outbound/createCampaign', legacyCampaignRecord, { permanent: '1', ...fields }, { timeoutMs: 15_000 });
    return { id: data.id, status: data.status, timezone: data.timezone ?? 'UTC' };
  }

  async updateLegacyCampaign(campaignId: number, fields: Record<string, string>) {
    await this.request('/api/v2/outbound/updateCampaign', legacyCampaignRecord, { id: String(campaignId), permanent: '1', ...fields }, { timeoutMs: 15_000 });
  }

  /** O modelo antigo só aceita .xls/.xlsx. */
  async uploadLegacyCallList(campaignId: number, xlsx: Uint8Array) {
    const file = new File([Uint8Array.from(xlsx)], 'contatos.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const { data } = await this.request('/api/v2/outbound/uploadCallList', z.object({ id: z.number().int().positive() }).passthrough(),
      { type: '1', campaign_id: String(campaignId) }, { files: { file }, timeoutMs: 60_000 });
    return { listId: data.id };
  }

  /** Cabeçalho lido pela Vox e as chaves que o roteiro aceita. Enquanto a Vox processa o arquivo, responde 453. */
  async legacyMatchData(listId: number, wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const { data } = await this.request('/api/v2/outbound/getMatchData',
          z.object({ data: z.array(z.array(z.unknown())), json: z.array(z.string()) }).passthrough(),
          { campaign_list_id: String(listId) }, { timeoutMs: 30_000 });
        return { headers: (data.data[0] ?? []).map((cell) => String(cell ?? '')), keys: data.json };
      } catch (error) {
        const processing = error instanceof HandledError && (error.details as { voxCode?: number } | undefined)?.voxCode === 453;
        if (!processing || attempt >= 6) throw error;
        await wait(5_000);
      }
    }
  }

  async setLegacyMatchedProperties(listId: number, properties: LegacyProperty[]) {
    await this.request('/api/v2/outbound/setMatchedProperties', z.unknown(), {
      hide_header: '0', campaign_list_id: String(listId), properties: JSON.stringify(properties),
    }, { timeoutMs: 30_000 });
  }

  /**
   * Preparo da lista, como o painel da Kit faz antes de iniciar: valida a campanha (número, colunas) e liga a lista a
   * ela (`call_list_id`). Sem isso a Vox recusa iniciar. Não disca. Devolve os problemas apontados (vazio = pronta).
   */
  async prepareLegacyCampaign(campaignId: number, listId?: number) {
    let campaignListId = listId;
    if (campaignListId === undefined) {
      const { data } = await this.request('/api/v2/outbound/getMainList', z.object({ id: z.number().int().positive() }).passthrough(), {
        campaign_id: String(campaignId),
      });
      campaignListId = data.id;
    }
    const { data } = await this.request('/api/v2/outbound/initPreparationProcess', preparationRecord, {
      campaign_list_id: String(campaignListId),
    }, { timeoutMs: 30_000 });
    return (data.status_data?.errors ?? []).map((error) => ({
      voxCode: error.code ?? null,
      voxMessage: error.message?.slice(0, 200) ?? null,
      message: (error.code ? PREPARATION_PROBLEMS[error.code] : undefined)
        ?? `A Vox apontou um problema na campanha: ${error.message ?? 'sem descrição'}${error.code ? ` (código ${error.code})` : ''}.`,
    }));
  }

  /** Prepara a lista e inicia. Problema no preparo vira erro com a explicação (a campanha continua em rascunho). */
  async startLegacyCampaign(campaignId: number, listId?: number) {
    const [problem] = await this.prepareLegacyCampaign(campaignId, listId);
    if (problem) {
      throw voxError(409, 'CAMPAIGN_NOT_READY', problem.message, { voxCode: problem.voxCode, voxMessage: problem.voxMessage });
    }
    await this.request('/api/v2/outbound/startCampaign', z.unknown(), { id: String(campaignId) }, { timeoutMs: 30_000 });
    const { data } = await this.request('/api/v2/outbound/getCampaign', legacyCampaignRecord, { id: String(campaignId) });
    return { status: data.status };
  }

  async deleteLegacyCampaign(campaignId: number) {
    await this.request('/api/v2/outbound/deleteCampaign', z.unknown(), { id: String(campaignId) }, { timeoutMs: 15_000 });
  }
}

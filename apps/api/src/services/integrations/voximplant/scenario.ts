import { z } from 'zod';

import { HandledError } from '../../../utils/http-validation';
import { applyScenarioVoice, scenarioVoice, type Voice, type VoiceSettings } from './voices';

/**
 * Roteiro (cenário) da Vox visto como uma sequência de passos.
 *
 * O `json_full` da Kit é um grafo JointJS: blocos `smartcalls.*` e ligações `standard.Link`. O LeadEngine não mexe na
 * estrutura (blocos, ligações, posições): só lê o conteúdo dos blocos que um usuário comum quer mudar e grava de volta
 * os mesmos campos. Tudo que não é editável aqui passa intacto. URL e cabeçalhos das requisições HTTP (que podem
 * carregar tokens) nunca saem desta camada.
 */

export const LIMITS = { speech: 2_000, whatsapp: 4_000, phrase: 100, phrases: 50 } as const;

export type Cell = {
  id: string;
  type: string;
  block_type?: string;
  model?: Record<string, unknown> | null;
  ports?: { items?: Array<{ id: string }> };
  source?: { id?: string; port?: string };
  target?: { id?: string; port?: string };
  z?: number;
};

export type StepKind = 'call' | 'question' | 'speech' | 'whatsapp' | 'data' | 'end' | 'other';

export type ScenarioStep = {
  id: string;
  kind: StepKind;
  label: string;
  fields: Record<string, unknown>;
  next: Array<{ label: string; to: string }>;
  warning?: string;
};

export type ScenarioChange = { stepId: string; field: string; value: unknown };

const invalidScenario = () => new HandledError({
  status: 422, code: 'VOX_SCENARIO_UNSUPPORTED',
  message: 'Não foi possível ler este roteiro. Edite-o direto no editor da Vox.',
});

const invalidChange = (message: string) => new HandledError({ status: 400, code: 'VOX_SCENARIO_CHANGE_INVALID', message });

export function parseCells(json: string): Cell[] {
  let graph: unknown;
  try {
    graph = JSON.parse(json);
  } catch {
    throw invalidScenario();
  }
  const cells = (graph as { cells?: unknown })?.cells;
  if (!Array.isArray(cells)) throw invalidScenario();
  return cells.filter((cell): cell is Cell => Boolean(cell) && typeof cell === 'object' && typeof (cell as Cell).id === 'string');
}

export const str = (value: unknown): string => (typeof value === 'string' ? value : '');
export const blockType = (cell: Cell) => cell.block_type ?? cell.type.replace(/^smartcalls\./, '');
export const model = (cell: Cell): Record<string, unknown> => (cell.model && typeof cell.model === 'object' ? cell.model : {});

/* ------------------------------------------------------------------ Mensagem de WhatsApp (corpo HTTP) */

type WhatsAppBody = { valid: boolean; text: string; values: Record<string, unknown> } | null;

/** Lê o texto de um corpo `{ to, text, … }`. Corpo quebrado: recupera o texto e os outros campos de texto simples. */
export function readWhatsAppBody(body: string): WhatsAppBody {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { text?: unknown }).text === 'string') {
      const values = parsed as Record<string, unknown>;
      return { valid: true, text: values.text as string, values };
    }
    return null;
  } catch {
    // Formato visto em produção: a aspa que fecha o texto faltando antes da próxima chave.
    const start = /"text"\s*:\s*"/.exec(body);
    if (!start) return null;
    const rest = body.slice(start.index + start[0].length);
    const end = /"\s*,\s*\n\s*"|",?\s*\n?\s*}\s*$|,\s*\n\s*"/.exec(rest);
    const rawText = end ? rest.slice(0, end.index) : rest;
    let text = rawText.replace(/"\s*$/, '');
    try {
      text = JSON.parse(`"${text}"`) as string;
    } catch {
      text = text.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    }
    const values: Record<string, unknown> = {};
    const outside = body.slice(0, start.index) + (end ? rest.slice(end.index) : '');
    for (const match of outside.matchAll(/"([A-Za-z_][\w-]*)"\s*:\s*"((?:[^"\\\n]|\\.)*)"/g)) {
      const [, key, value] = match;
      if (key && key !== 'text') {
        try {
          values[key] = JSON.parse(`"${value}"`);
        } catch {
          values[key] = value;
        }
      }
    }
    return { valid: false, text, values };
  }
}

export const WHATSAPP_PRIORITIES = ['high', 'normal', 'low'] as const;
export type WhatsAppPriority = (typeof WHATSAPP_PRIORITIES)[number];

/** Ordem de saída pedida ao webhook do LeadEngine (`priority` no corpo); sem a chave, normal. */
export const whatsAppPriority = (values: Record<string, unknown>): WhatsAppPriority =>
  (WHATSAPP_PRIORITIES as readonly unknown[]).includes(values.priority) ? values.priority as WhatsAppPriority : 'normal';

type WhatsAppPatch = { text?: string; priority?: WhatsAppPriority; enabled?: boolean };

/** Regrava o corpo como JSON válido, mudando só o que veio em `patch` e preservando as outras chaves. */
function writeWhatsAppBody(body: string, patch: WhatsAppPatch): string {
  const current = readWhatsAppBody(body);
  if (!current) throw invalidChange('Esta requisição não é uma mensagem de WhatsApp que o LeadEngine consegue editar.');
  const { to, text: _text, priority: _priority, enabled: _enabled, ...others } = current.values;
  const priority = patch.priority ?? whatsAppPriority(current.values);
  const enabled = patch.enabled ?? current.values.enabled !== false;
  // Mantém a ordem habitual (to, text, demais) para o corpo continuar legível no editor da Vox. `priority` e `enabled`
  // só aparecem quando saem do padrão (normal, ligada).
  return JSON.stringify({
    ...(to === undefined ? {} : { to }),
    text: patch.text ?? current.text,
    ...others,
    ...(priority === 'normal' ? {} : { priority }),
    ...(enabled ? {} : { enabled: false }),
  }, null, 2);
}

/** A requisição vai para o webhook de envio do LeadEngine (Canais → WhatsApp → Integrar com a Kitvox)? */
export const isLeadEngineWebhook = (url: string) => /\/api\/integrations\/whatsapp\/instances\/[^/]+\/webhook\/?(?:[?#].*)?$/.test(url);

function whatsAppDestination(url: string): string {
  const instance = /\/whatsapp\/instances\/([^/]+)\/webhook/.exec(url);
  if (instance?.[1]) return `Número de WhatsApp ${decodeURIComponent(instance[1])}`;
  try {
    return `Serviço externo (${new URL(url).hostname})`;
  } catch {
    return 'Serviço externo';
  }
}

/* ------------------------------------------------------------------ Passos */

const OUTCOME_LABELS: Record<string, Record<string, string>> = {
  CallPSTN: { SUCCESS: 'Atendeu', ERROR: 'Não atendeu', voiceMailDetection: 'Caixa postal' },
  IVRASR: { ERROR: 'Não respondeu ou não entendeu' },
  IVR: { ERROR: 'Não respondeu ou não entendeu' },
};

function stepFor(cell: Cell): Omit<ScenarioStep, 'next'> | null {
  const type = blockType(cell);
  const m = model(cell);
  const label = str(m.blockLabel).trim();
  switch (type) {
    case 'ScenarioStart':
      return null;
    case 'CallPSTN':
      return {
        id: cell.id, kind: 'call', label: label || 'Ligação para o cliente',
        fields: { dialSeconds: Number(m.dialingTime) || null, voicemailDetection: m.vmd === true },
      };
    case 'IVRASR':
    case 'IVR': {
      const ports = Array.isArray(m.ports) ? m.ports as Array<Record<string, unknown>> : [];
      return {
        id: cell.id, kind: 'question', label: label || 'Pergunta',
        fields: {
          text: str(m.ttsText),
          retryText: m.error_flag === false ? null : str(m.error_ttsText),
          answers: ports.map((port) => ({
            id: str(port.id),
            label: str(port.displayString) || str(port.id),
            key: str(port.buttonString) || null,
            phrases: Array.isArray(port.asr_text) ? port.asr_text.filter((item): item is string => typeof item === 'string') : [],
          })),
        },
        ...(m.playerType && m.playerType !== 'tts' ? { warning: 'Esta pergunta toca um áudio gravado: o texto não é falado.' } : {}),
      };
    }
    case 'TTSPlayer':
      return { id: cell.id, kind: 'speech', label: label || 'Fala', fields: { text: str(m.ttsText) } };
    case 'HTTPRequest': {
      const request = (m.json ?? {}) as { destination?: { url?: unknown }; body?: unknown };
      const url = str(request.destination?.url);
      const body = readWhatsAppBody(str(request.body));
      if (!body) return { id: cell.id, kind: 'other', label: label || 'Integração', fields: { description: 'Envia dados para outro sistema' } };
      const managed = isLeadEngineWebhook(url);
      return {
        id: cell.id, kind: 'whatsapp', label: label || 'Mensagem de WhatsApp',
        fields: {
          text: body.text, destination: whatsAppDestination(url), valid: body.valid,
          // Só o webhook do LeadEngine entende prioridade e "não enviar"; para outro serviço o corpo não ganha essas chaves.
          managed,
          ...(managed ? { priority: whatsAppPriority(body.values), enabled: body.values.enabled !== false } : {}),
          hasEventId: typeof body.values.eventId === 'string' && body.values.eventId.trim().length > 0,
        },
        ...(body.valid ? {} : {
          warning: 'A mensagem está com o formato quebrado e não é enviada. Salve o texto aqui para corrigir.',
        }),
      };
    }
    case 'DataEditMultiple': {
      const changes = Array.isArray(m.changes) ? m.changes as Array<{ f?: { value?: unknown }; v?: unknown }> : [];
      return {
        id: cell.id, kind: 'data', label: label || 'Registra informação',
        fields: {
          assignments: changes.map((change) => ({
            variable: str(change.f?.value).replace(/^\{\{\s*|\s*\}\}$/g, ''),
            value: str(change.v),
          })),
        },
      };
    }
    case 'SuccessAttempt':
      return { id: cell.id, kind: 'data', label: label || 'Marca a ligação como sucesso', fields: {} };
    case 'CallRecord':
      return { id: cell.id, kind: 'other', label: label || 'Grava a ligação', fields: {} };
    case 'CallEnd':
      return { id: cell.id, kind: 'end', label: label || 'Fim', fields: {} };
    default:
      return { id: cell.id, kind: 'other', label: label || type, fields: {} };
  }
}

function outcomeLabel(cell: Cell, port: string | undefined): string {
  if (!port) return '';
  const type = blockType(cell);
  const fixed = OUTCOME_LABELS[type]?.[port];
  if (fixed) return fixed;
  if (type === 'IVRASR' || type === 'IVR') {
    const ports = Array.isArray(model(cell).ports) ? model(cell).ports as Array<Record<string, unknown>> : [];
    const answer = ports.find((item) => item.id === port);
    if (answer) return `Respondeu “${str(answer.displayString) || port}”`;
  }
  return '';
}

const VARIABLE = /\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g;

export function scenarioSteps(json: string) {
  const cells = parseCells(json);
  const blocks = new Map(cells.filter((cell) => cell.type !== 'standard.Link').map((cell) => [cell.id, cell]));
  const links = cells.filter((cell) => cell.type === 'standard.Link' && cell.source?.id && cell.target?.id);

  // Ordem de leitura: a partir do início, seguindo as saídas na ordem das portas.
  const order: string[] = [];
  const seen = new Set<string>();
  const start = [...blocks.values()].find((cell) => blockType(cell) === 'ScenarioStart');
  const queue = start ? [start.id] : [];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const link of links.filter((item) => item.source?.id === id)) queue.push(link.target!.id!);
  }
  for (const id of blocks.keys()) if (!seen.has(id)) order.push(id);

  const steps: ScenarioStep[] = [];
  const hidden = new Set<string>();
  for (const id of order) {
    const cell = blocks.get(id)!;
    const step = stepFor(cell);
    if (!step) {
      hidden.add(id);
      continue;
    }
    steps.push({
      ...step,
      next: links.filter((link) => link.source?.id === id && blocks.has(link.target!.id!))
        .map((link) => ({ label: outcomeLabel(cell, link.source?.port), to: link.target!.id! })),
    });
  }

  const variables = new Set<string>();
  // O número discado também vem da planilha ({{phone}}).
  for (const cell of blocks.values()) {
    if (blockType(cell) === 'CallPSTN') for (const match of str(model(cell).number).matchAll(VARIABLE)) variables.add(match[1]!);
  }
  for (const step of steps) {
    for (const value of [step.fields.text, step.fields.retryText]) {
      if (typeof value === 'string') for (const match of value.matchAll(VARIABLE)) variables.add(match[1]!);
    }
  }
  return { steps, variables: [...variables].sort(), voice: scenarioVoice(cells) };
}

/* ------------------------------------------------------------------ Alterações */

const textValue = (max: number, allowEmpty = false) => z.string().max(max, `O texto pode ter até ${max} caracteres.`)
  .refine((value) => allowEmpty || value.trim().length > 0, 'O texto não pode ficar vazio.');
const phrasesValue = z.array(z.string().trim().min(1).max(LIMITS.phrase)).min(1, 'Deixe ao menos uma frase.').max(LIMITS.phrases);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidChange(parsed.error.issues[0]?.message ?? 'Valor inválido.');
  return parsed.data;
}

/**
 * Aplica as alterações ao JSON do rascunho e devolve o JSON novo. Recusa campo que o passo não tem.
 * Com `voice`, troca também a voz de todos os blocos que falam (ver voices.ts).
 */
export function applyScenarioChanges(
  json: string, changes: ScenarioChange[], voice?: { settings: VoiceSettings; voices: Voice[] },
): string {
  let graph: { cells: Cell[] };
  try {
    graph = JSON.parse(json) as { cells: Cell[] };
  } catch {
    throw invalidScenario();
  }
  if (!Array.isArray(graph?.cells)) throw invalidScenario();
  const byId = new Map(graph.cells.filter((cell) => cell && typeof cell.id === 'string').map((cell) => [cell.id, cell]));

  for (const { stepId, field, value } of changes) {
    const cell = byId.get(stepId);
    const step = cell && stepFor(cell);
    if (!cell || !step) throw invalidChange('O roteiro mudou na Vox. Recarregue a página.');
    const m = cell.model ?? (cell.model = {});

    if (step.kind === 'call' && field === 'dialSeconds') {
      m.dialingTime = parse(z.number().int().min(10, 'Mínimo de 10 segundos.').max(120, 'Máximo de 120 segundos.'), value);
    } else if (step.kind === 'call' && field === 'voicemailDetection') {
      m.vmd = parse(z.boolean(), value);
    } else if ((step.kind === 'speech' || step.kind === 'question') && field === 'text') {
      m.ttsText = parse(textValue(LIMITS.speech), value);
    } else if (step.kind === 'question' && field === 'retryText' && step.fields.retryText !== null) {
      m.error_ttsText = parse(textValue(LIMITS.speech), value);
    } else if (step.kind === 'question' && /^answers\.[^.]+\.phrases$/.test(field)) {
      const portId = field.slice('answers.'.length, -'.phrases'.length);
      const port = (Array.isArray(m.ports) ? m.ports as Array<Record<string, unknown>> : []).find((item) => item.id === portId);
      if (!port) throw invalidChange('A resposta não existe mais neste roteiro. Recarregue a página.');
      port.asr_text = parse(phrasesValue, value);
    } else if (step.kind === 'whatsapp' && field === 'text') {
      const request = m.json as { body?: unknown };
      request.body = writeWhatsAppBody(str(request.body), { text: parse(textValue(LIMITS.whatsapp), value) });
    } else if (step.kind === 'whatsapp' && step.fields.managed === true && field === 'priority') {
      const request = m.json as { body?: unknown };
      request.body = writeWhatsAppBody(str(request.body), { priority: parse(z.enum(WHATSAPP_PRIORITIES), value) });
    } else if (step.kind === 'whatsapp' && step.fields.managed === true && field === 'enabled') {
      const request = m.json as { body?: unknown };
      request.body = writeWhatsAppBody(str(request.body), { enabled: parse(z.boolean(), value) });
    } else {
      throw invalidChange('Este campo não pode ser editado pelo LeadEngine.');
    }
  }
  if (voice) applyScenarioVoice(graph.cells, voice.settings, voice.voices);
  return JSON.stringify(graph);
}

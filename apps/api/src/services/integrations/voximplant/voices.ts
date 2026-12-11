import { z } from 'zod';

import { HandledError } from '../../../utils/http-validation';

/**
 * Vozes em português do Brasil que a Vox oferece e a voz de um roteiro.
 *
 * O catálogo vem de `helper/getTtsVoice` (o mesmo que o editor da Kit usa): `VoiceList.<Provedor>` → nomes. O editor
 * grava `ttsLanguage = VoiceList.<Provedor>` e `ttsVoice = <nome do catálogo>` (as neurais com o prefixo `Neural.`)
 * em cada bloco que fala; o modelo e os ajustes da ElevenLabs ficam no mesmo bloco.
 * Preço por milhão de caracteres na tabela da Voximplant (dez/2026; a fatura da ElevenLabs saiu ~7% acima da tabela).
 * A recomendação é a do estudo de vozes: ElevenLabs Rener, Conrado e Scheila no Flash; Microsoft Antonio e Francisca
 * como alternativa barata.
 */

export type Provider = 'ElevenLabs' | 'Microsoft' | 'Google' | 'Amazon' | 'IBM';
const PROVIDERS: Provider[] = ['ElevenLabs', 'Microsoft', 'Google', 'Amazon', 'IBM'];

export type Voice = {
  provider: Provider;
  value: string;
  name: string;
  gender: 'female' | 'male' | null;
  recommended: boolean;
  /** Dólares por milhão de caracteres. */
  pricePerMillion: number;
};

export const MODELS = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5', recommended: true, deprecated: false, pricePerMillion: 60,
    description: 'Rápido e natural. O indicado para ligação.' },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2', recommended: false, deprecated: false, pricePerMillion: 120,
    description: 'Um pouco mais expressivo, custa o dobro e demora mais para começar a falar.' },
  { id: 'eleven_turbo_v2_5', label: 'Turbo v2.5', recommended: false, deprecated: true, pricePerMillion: 60,
    description: 'Descontinuado pela ElevenLabs; o Flash tem a mesma qualidade.' },
] as const;
export type ModelId = (typeof MODELS)[number]['id'];
const MODEL_IDS = MODELS.map((model) => model.id) as [ModelId, ...ModelId[]];

export const ELEVENLABS_DEFAULTS = { model: 'eleven_flash_v2_5' as ModelId, stability: 60, similarity: 75, style: 10 };

const RECOMMENDED = new Set(['ElevenLabs.Rener', 'ElevenLabs.Conrado', 'ElevenLabs.Scheila', 'Microsoft.Antonio', 'Microsoft.Francisca']);
const ORDER = ['ElevenLabs.Rener', 'ElevenLabs.Conrado', 'ElevenLabs.Scheila', 'Microsoft.Antonio', 'Microsoft.Francisca'];

const GENDERS: Record<string, 'female' | 'male'> = {
  'ElevenLabs.Conrado': 'male', 'ElevenLabs.Rener': 'male', 'ElevenLabs.Marcio': 'male', 'ElevenLabs.Vinicius': 'male',
  'ElevenLabs.Samuel': 'male', 'ElevenLabs.Pedro': 'male', 'ElevenLabs.Scheila': 'female',
  'Microsoft.Antonio': 'male', 'Microsoft.Francisca': 'female', 'Microsoft.Thalita': 'female',
  'Amazon.Vitoria': 'female', 'Amazon.Ricardo': 'male', 'Amazon.Camila': 'female', 'IBM.Isabela': 'female',
  'Google.Standard A': 'female', 'Google.Standard B': 'male', 'Google.Standard C': 'female', 'Google.Standard D': 'female',
  'Google.Standard E': 'male', 'Google.Wavenet A': 'female', 'Google.Wavenet B': 'male', 'Google.Wavenet C': 'female',
  'Google.Wavenet D': 'female', 'Google.Wavenet E': 'male', 'Google.Neural2 A': 'female', 'Google.Neural2 B': 'male',
  'Google.Neural2 C': 'female',
};

function price(provider: Provider, value: string): number {
  const neural = value.startsWith('Neural.');
  switch (provider) {
    case 'ElevenLabs': return 60;
    case 'Microsoft': return 20;
    case 'Amazon': return neural ? 20 : 5;
    case 'IBM': return 25;
    case 'Google': return value.includes('Wavenet') ? 30 : value.includes('Neural2') ? 20 : 10;
  }
}

/** Nome legível: `pt_BR_Conrado_<id>` → Conrado, `Neural.pt_BR_AntonioNeural` → Antonio, `pt_BR_Wavenet_A` → Wavenet A. */
function voiceName(provider: Provider, value: string): string {
  const bare = value.replace(/^Neural\./, '').replace(/^pt_BR_/, '');
  if (provider === 'ElevenLabs') return bare.split('_')[0] ?? bare;
  if (provider === 'Microsoft') return bare.replace(/Neural$/, '');
  return bare.replace(/_/g, ' ');
}

const catalogSchema = z.record(z.string(), z.unknown());

/** Vozes pt-BR do catálogo da Vox, recomendadas primeiro. */
export function brazilianVoices(catalog: unknown): Voice[] {
  const parsed = catalogSchema.safeParse(catalog);
  if (!parsed.success) return [];
  const voices: Voice[] = [];
  for (const provider of PROVIDERS) {
    const list = parsed.data[`VoiceList.${provider}`];
    if (!Array.isArray(list)) continue;
    for (const value of list) {
      if (typeof value !== 'string' || !/^(Neural\.)?pt_BR_/.test(value)) continue;
      const name = voiceName(provider, value);
      const key = `${provider}.${name}`;
      const neural = value.startsWith('Neural.') && provider !== 'Microsoft';
      voices.push({
        provider, value,
        name: neural ? `${name} (neural)` : name,
        gender: GENDERS[key] ?? null,
        recommended: !neural && RECOMMENDED.has(key),
        pricePerMillion: price(provider, value),
      });
    }
  }
  const rank = (voice: Voice) => {
    const index = ORDER.indexOf(`${voice.provider}.${voice.name}`);
    return index === -1 ? ORDER.length + PROVIDERS.indexOf(voice.provider) : index;
  };
  return voices.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'pt-BR'));
}

/* ------------------------------------------------------------------ Voz do roteiro */

export const voiceSchema = z.object({
  provider: z.enum(PROVIDERS as [Provider, ...Provider[]]),
  voice: z.string().min(1).max(200),
  model: z.enum(MODEL_IDS).optional(),
  stability: z.number().int().min(0).max(100).optional(),
  similarity: z.number().int().min(0).max(100).optional(),
  style: z.number().int().min(0).max(100).optional(),
});
export type VoiceSettings = z.infer<typeof voiceSchema>;

type Model = Record<string, unknown>;
type Cell = { id?: unknown; type?: unknown; block_type?: unknown; model?: Model | null };

const SPEAKING = new Set(['IVRASR', 'IVR', 'TTSPlayer']);
const blockType = (cell: Cell) => (typeof cell.block_type === 'string' ? cell.block_type : String(cell.type ?? '').replace(/^smartcalls\./, ''));
const speaking = (cells: Cell[]) => cells.filter((cell) => cell && typeof cell === 'object' && SPEAKING.has(blockType(cell)) && cell.model);
const int = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null);

export type ScenarioVoice = {
  provider: string | null;
  voice: string | null;
  model: string | null;
  stability: number | null;
  similarity: number | null;
  style: number | null;
  /** Os blocos que falam não usam todos a mesma voz. */
  mixed: boolean;
  blocks: number;
};

/** A voz do roteiro (a do primeiro bloco que fala) e se os outros blocos usam outra. */
export function scenarioVoice(cells: Cell[]): ScenarioVoice {
  const blocks = speaking(cells);
  const first = blocks[0]?.model ?? {};
  const provider = typeof first.ttsLanguage === 'string' ? first.ttsLanguage.replace(/^VoiceList\./, '') : null;
  // Modelo e ajustes só valem na ElevenLabs; em outro provedor o bloco guarda os antigos, que não contam.
  const elevenLabs = provider === 'ElevenLabs';
  const signature = (m: Model) => `${String(m.ttsLanguage)}|${String(m.ttsVoice)}|${m.ttsLanguage === 'VoiceList.ElevenLabs' ? String(m.ttsModel ?? '') : ''}`;
  return {
    provider,
    voice: typeof first.ttsVoice === 'string' ? first.ttsVoice : null,
    model: elevenLabs && typeof first.ttsModel === 'string' ? first.ttsModel : null,
    stability: elevenLabs ? int(first.stability) : null,
    similarity: elevenLabs ? int(first.similarityBoost) : null,
    style: elevenLabs ? int(first.styleExaggeration) : null,
    mixed: new Set(blocks.map((cell) => signature(cell.model!))).size > 1,
    blocks: blocks.length,
  };
}

/** Grava a voz em todos os blocos que falam (texto principal e repetição). Recusa voz que não está no catálogo. */
export function applyScenarioVoice(cells: Cell[], settings: VoiceSettings, voices: Voice[]) {
  const chosen = voices.find((voice) => voice.provider === settings.provider && voice.value === settings.voice);
  if (!chosen) {
    throw new HandledError({ status: 400, code: 'VOX_VOICE_UNKNOWN', message: 'Esta voz não está disponível na Vox. Escolha outra.' });
  }
  const blocks = speaking(cells);
  if (!blocks.length) {
    throw new HandledError({ status: 400, code: 'VOX_SCENARIO_CHANGE_INVALID', message: 'Este roteiro não tem falas.' });
  }
  const language = `VoiceList.${chosen.provider}`;
  for (const cell of blocks) {
    const m = cell.model!;
    m.ttsLanguage = language;
    m.ttsVoice = chosen.value;
    m.error_ttsLanguage = language;
    m.error_ttsVoice = chosen.value;
    if (chosen.provider === 'ElevenLabs') {
      m.ttsModel = settings.model ?? ELEVENLABS_DEFAULTS.model;
      m.stability = settings.stability ?? int(m.stability) ?? ELEVENLABS_DEFAULTS.stability;
      m.similarityBoost = settings.similarity ?? int(m.similarityBoost) ?? ELEVENLABS_DEFAULTS.similarity;
      m.styleExaggeration = settings.style ?? int(m.styleExaggeration) ?? ELEVENLABS_DEFAULTS.style;
    }
  }
}

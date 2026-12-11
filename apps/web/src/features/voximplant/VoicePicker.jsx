import { AlertTriangle, AudioLines } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

/**
 * Voz do roteiro: provedor, voz e, na ElevenLabs, modelo e ajustes. Vale para todas as falas do roteiro.
 * Catálogo e recomendação vêm da API (services/integrations/voximplant/voices.ts).
 */

const PROVIDER_ORDER = ['ElevenLabs', 'Microsoft', 'Google', 'Amazon', 'IBM'];
const GENDER = { female: 'feminina', male: 'masculina' };
const FALLBACK_DEFAULTS = { model: 'eleven_flash_v2_5', stability: 60, similarity: 75, style: 10 };
const selectClass = 'h-9 w-full rounded-md border border-input bg-background px-3 text-sm';
const usd = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const number = new Intl.NumberFormat('pt-BR');

const SLIDERS = [
  { key: 'stability', label: 'Estabilidade', hint: 'Mais alto: fala mais constante. Mais baixo: mais emoção, mas pode variar entre ligações.' },
  { key: 'similarity', label: 'Fidelidade à voz', hint: 'Quanto a fala se parece com a voz original. Muito alto pode realçar ruídos.' },
  { key: 'style', label: 'Exagero de estilo', hint: 'Deixe baixo (0 a 15) em ligação: valores altos soam teatrais e demoram mais para começar.' },
];

/** Configuração inicial a partir da voz atual do roteiro. */
export function voiceSettingsFrom(current) {
  if (!current?.provider || !current.voice) return null;
  const settings = { provider: current.provider, voice: current.voice };
  if (current.provider === 'ElevenLabs') {
    settings.model = current.model ?? FALLBACK_DEFAULTS.model;
    settings.stability = current.stability ?? FALLBACK_DEFAULTS.stability;
    settings.similarity = current.similarity ?? FALLBACK_DEFAULTS.similarity;
    settings.style = current.style ?? FALLBACK_DEFAULTS.style;
  }
  return settings;
}

const keyOf = (voice) => `${voice.provider}|${voice.value}`;
const describe = (voice) => [voice.name, GENDER[voice.gender]].filter(Boolean).join(' · ');

export function VoicePicker({ current, value, onChange, catalog, disabled, spokenChars }) {
  const voices = catalog.data?.voices ?? [];
  const models = catalog.data?.models ?? [];
  const defaults = catalog.data?.defaults ?? FALLBACK_DEFAULTS;
  const selected = value ? voices.find((voice) => voice.provider === value.provider && voice.value === value.voice) : null;
  const isElevenLabs = value?.provider === 'ElevenLabs';
  const model = isElevenLabs ? models.find((item) => item.id === value.model) : null;
  const price = model?.pricePerMillion ?? selected?.pricePerMillion ?? null;
  const currentModel = models.find((item) => item.id === current?.model);

  function pickVoice(key) {
    const voice = voices.find((item) => keyOf(item) === key);
    if (!voice) return;
    const next = { provider: voice.provider, voice: voice.value };
    if (voice.provider === 'ElevenLabs') {
      // Mantém os ajustes em uso; vindo de outro provedor, volta aos do roteiro (se era ElevenLabs) ou aos recomendados.
      const original = current?.provider === 'ElevenLabs' ? voiceSettingsFrom(current) : null;
      const base = value?.provider === 'ElevenLabs' ? value : original ?? defaults;
      next.model = base.model ?? defaults.model;
      next.stability = base.stability ?? defaults.stability;
      next.similarity = base.similarity ?? defaults.similarity;
      next.style = base.style ?? defaults.style;
    }
    onChange(next);
  }

  const recommended = voices.filter((voice) => voice.recommended);
  const groups = PROVIDER_ORDER.map((provider) => [provider, voices.filter((voice) => voice.provider === provider && !voice.recommended)])
    .filter(([, list]) => list.length);
  const known = Boolean(selected);

  return (
    <Card className="gap-0 py-0">
      <CardContent className="space-y-4 px-4 py-4">
        <div className="flex items-start gap-3">
          <AudioLines aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div className="space-y-0.5">
            <h3 className="font-medium">Voz da ligação</h3>
            <p className="text-sm text-muted-foreground">Vale para todas as falas do roteiro. Para ouvir antes de publicar, use a prévia do editor da Vox.</p>
          </div>
        </div>

        {catalog.isPending && <p role="status" className="text-sm text-muted-foreground">Carregando vozes…</p>}
        {catalog.isError && <p role="alert" className="text-sm text-destructive">{getFriendlyErrorMessage(catalog.error)}</p>}
        {!value && catalog.isSuccess && <p className="text-sm text-muted-foreground">Este roteiro não tem falas com voz sintética.</p>}

        {value && catalog.isSuccess && (
          <>
            {current?.mixed && (
              <p className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                As falas deste roteiro usam vozes diferentes. Ao trocar a voz aqui, todas passam a usar a mesma.
              </p>
            )}
            {currentModel?.deprecated && (
              <p className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                O roteiro usa o modelo {currentModel.label}, descontinuado pela ElevenLabs. Troque para o Flash v2.5: mesma qualidade e mesmo preço.
              </p>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="vox-voice">Voz</Label>
                <select id="vox-voice" className={selectClass} disabled={disabled} value={known ? keyOf(selected) : ''} onChange={(event) => pickVoice(event.target.value)}>
                  {!known && <option value="" disabled>{`Voz atual (${value.voice})`}</option>}
                  {recommended.length > 0 && (
                    <optgroup label="Recomendadas">
                      {recommended.map((voice) => <option key={keyOf(voice)} value={keyOf(voice)}>{`${describe(voice)} · ${voice.provider}`}</option>)}
                    </optgroup>
                  )}
                  {groups.map(([provider, list]) => (
                    <optgroup key={provider} label={provider}>
                      {list.map((voice) => <option key={keyOf(voice)} value={keyOf(voice)}>{describe(voice)}</option>)}
                    </optgroup>
                  ))}
                </select>
              </div>

              {isElevenLabs && (
                <div className="space-y-1.5">
                  <Label htmlFor="vox-voice-model">Modelo</Label>
                  <select id="vox-voice-model" className={selectClass} disabled={disabled} value={value.model ?? ''} onChange={(event) => onChange({ ...value, model: event.target.value })}>
                    {models.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}{item.recommended ? ' (recomendado)' : ''}{item.deprecated ? ' (descontinuado)' : ''}
                      </option>
                    ))}
                  </select>
                  {model && <p className="text-xs text-muted-foreground">{model.description}</p>}
                </div>
              )}
            </div>

            {isElevenLabs && (
              <div className="space-y-3">
                <div className="grid gap-4 sm:grid-cols-3">
                  {SLIDERS.map(({ key, label, hint }) => (
                    <div key={key} className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor={`vox-voice-${key}`}>{label}</Label>
                        <span className="text-sm font-medium tabular-nums">{value[key]}</span>
                      </div>
                      <input id={`vox-voice-${key}`} type="range" min={0} max={100} step={1} className="w-full" disabled={disabled}
                        value={value[key] ?? 0} onChange={(event) => onChange({ ...value, [key]: Number(event.target.value) })} />
                      <p className="text-xs text-muted-foreground">{hint}</p>
                    </div>
                  ))}
                </div>
                {!disabled && (
                  <Button type="button" variant="outline" size="sm"
                    onClick={() => onChange({ ...value, stability: defaults.stability, similarity: defaults.similarity, style: defaults.style })}>
                    Usar ajustes recomendados ({defaults.stability} · {defaults.similarity} · {defaults.style})
                  </Button>
                )}
              </div>
            )}

            {price !== null && spokenChars > 0 && (
              <p className="text-xs text-muted-foreground">
                Custo da voz: cerca de {usd.format((price * spokenChars) / 1000)} a cada mil ligações atendidas
                ({number.format(spokenChars)} caracteres falados por ligação; US$ {number.format(price)} por milhão de caracteres). A linha telefônica é cobrada à parte.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { applyScenarioChanges, scenarioSteps } from './scenario';
import { brazilianVoices } from './voices';

const { json_full: json } = JSON.parse(readFileSync(join(__dirname, '__fixtures__/scenario-oferta.json'), 'utf8')) as { json_full: string };

// Recorte do catálogo de helper/getTtsVoice (formato real: VoiceList.<Provedor> → nomes).
const catalog = {
  'VoiceList.ElevenLabs': ['en_US_Rachel_21m00Tcm4TlvDq8ikWAM', 'pt_PT_Adam_pNInz6obpgDQGcFmaJgB',
    'pt_BR_Conrado_jLIW7D3ar1H9coBmNcVS', 'pt_BR_Scheila_cyD08lEy76q03ER1jZ7y', 'pt_BR_Rener_JNI7HKGyqNaHqfihNoCi',
    'pt_BR_Dudy_5p9IbzcK4R8rN1fpGdMF'],
  'VoiceList.Microsoft': ['Neural.en_US_AriaNeural', 'Neural.pt_BR_AntonioNeural', 'Neural.pt_BR_FranciscaNeural'],
  'VoiceList.Google': ['pt_BR_Wavenet_A', 'pt_BR_Standard_B', 'pt_BR_Neural2_C'],
  'VoiceList.Amazon': ['en_US_Joanna', 'pt_BR_Vitoria', 'Neural.pt_BR_Camila'],
  'VoiceList.IBM': ['pt_BR_Isabela', 'Neural.pt_BR_Isabela'],
  'VoiceList.Default': ['pt_PT_Ines'],
  'VoiceList.Yandex': 'não é lista',
};
const voices = brazilianVoices(catalog);
const QUESTION = 'bb63f045-03b1-4223-905f-aa39ddcc991e';

describe('vozes da Vox', () => {
  it('lista só pt-BR, com as recomendadas primeiro e nomes legíveis', () => {
    expect(voices.slice(0, 5).map((voice) => `${voice.provider}.${voice.name}`)).toEqual([
      'ElevenLabs.Rener', 'ElevenLabs.Conrado', 'ElevenLabs.Scheila', 'Microsoft.Antonio', 'Microsoft.Francisca',
    ]);
    expect(voices.slice(0, 5).every((voice) => voice.recommended)).toBe(true);
    expect(voices.filter((voice) => voice.recommended)).toHaveLength(5);
    expect(voices.map((voice) => voice.value)).not.toContain('pt_PT_Adam_pNInz6obpgDQGcFmaJgB');
    expect(voices.map((voice) => voice.value)).not.toContain('pt_PT_Ines');
    expect(voices.find((voice) => voice.value === 'Neural.pt_BR_Camila')).toMatchObject({ name: 'Camila (neural)', gender: 'female', pricePerMillion: 20 });
    expect(voices.find((voice) => voice.value === 'pt_BR_Vitoria')).toMatchObject({ pricePerMillion: 5 });
    expect(voices.find((voice) => voice.value === 'pt_BR_Wavenet_A')).toMatchObject({ name: 'Wavenet A', pricePerMillion: 30 });
    expect(voices.find((voice) => voice.name === 'Dudy')).toMatchObject({ gender: null, recommended: false });
    expect(voices).toHaveLength(13);
  });

  it('catálogo inesperado vira lista vazia', () => {
    expect(brazilianVoices(null)).toEqual([]);
    expect(brazilianVoices(['x'])).toEqual([]);
  });
});

describe('voz do roteiro', () => {
  it('mostra a voz atual dos blocos que falam', () => {
    expect(scenarioSteps(json).voice).toEqual({
      provider: 'ElevenLabs', voice: 'pt_BR_Conrado_jLIW7D3ar1H9coBmNcVS', model: 'eleven_turbo_v2_5',
      stability: 50, similarity: 50, style: 48, mixed: false, blocks: 3,
    });
  });

  it('troca voz, modelo e ajustes em todos os blocos, junto com textos', () => {
    const next = applyScenarioChanges(json, [{ stepId: QUESTION, field: 'text', value: 'Oi {{first_name}}, {{saque_extenso}}.' }], {
      settings: { provider: 'ElevenLabs', voice: 'pt_BR_Rener_JNI7HKGyqNaHqfihNoCi', model: 'eleven_flash_v2_5', stability: 60, similarity: 75, style: 10 },
      voices,
    });
    const { voice, variables } = scenarioSteps(next);
    expect(voice).toEqual({
      provider: 'ElevenLabs', voice: 'pt_BR_Rener_JNI7HKGyqNaHqfihNoCi', model: 'eleven_flash_v2_5',
      stability: 60, similarity: 75, style: 10, mixed: false, blocks: 3,
    });
    expect(variables).toContain('saque_extenso');
    const question = (JSON.parse(next) as { cells: Array<{ id: string; model: Record<string, unknown> }> }).cells.find((cell) => cell.id === QUESTION)!;
    expect(question.model).toMatchObject({
      error_ttsLanguage: 'VoiceList.ElevenLabs', error_ttsVoice: 'pt_BR_Rener_JNI7HKGyqNaHqfihNoCi', asrLanguage: 'Microsoft.pt_BR',
    });
  });

  it('troca para a Microsoft sem mexer nos ajustes da ElevenLabs', () => {
    const next = applyScenarioChanges(json, [], { settings: { provider: 'Microsoft', voice: 'Neural.pt_BR_AntonioNeural' }, voices });
    expect(scenarioSteps(next).voice).toEqual({
      provider: 'Microsoft', voice: 'Neural.pt_BR_AntonioNeural', model: null, stability: null, similarity: null, style: null, mixed: false, blocks: 3,
    });
    const question = (JSON.parse(next) as { cells: Array<{ id: string; model: Record<string, unknown> }> }).cells.find((cell) => cell.id === QUESTION)!;
    expect(question.model).toMatchObject({ ttsLanguage: 'VoiceList.Microsoft', error_ttsVoice: 'Neural.pt_BR_AntonioNeural', stability: 50 });
  });

  it('recusa voz fora do catálogo ou de outro provedor', () => {
    expect(() => applyScenarioChanges(json, [], { settings: { provider: 'ElevenLabs', voice: 'pt_BR_Inventada_x' }, voices }))
      .toThrow('Esta voz não está disponível');
    expect(() => applyScenarioChanges(json, [], { settings: { provider: 'Google', voice: 'Neural.pt_BR_AntonioNeural' }, voices }))
      .toThrow('Esta voz não está disponível');
  });

  it('aponta quando os blocos usam vozes diferentes', () => {
    const graph = JSON.parse(json) as { cells: Array<{ id: string; model: Record<string, unknown> | null }> };
    graph.cells.find((cell) => cell.id === QUESTION)!.model!.ttsVoice = 'pt_BR_Scheila_cyD08lEy76q03ER1jZ7y';
    expect(scenarioSteps(JSON.stringify(graph)).voice.mixed).toBe(true);
  });
});

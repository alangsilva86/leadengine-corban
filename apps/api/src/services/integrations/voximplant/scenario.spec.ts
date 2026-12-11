import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { applyScenarioChanges, readWhatsAppBody, scenarioSteps } from './scenario';

// Roteiro real de uma campanha (tokens e URLs trocados por valores fictícios).
const { json_full: json } = JSON.parse(readFileSync(join(__dirname, '__fixtures__/scenario-oferta.json'), 'utf8')) as { json_full: string };

const IDS = {
  call: '26edf9e7-c278-4593-a6c4-ec81af064a00',
  question: 'bb63f045-03b1-4223-905f-aa39ddcc991e',
  goodbye: 'c641a29d-a401-4726-b47e-20cb2cf3a94a',
  whatsapp: 'afcb61bf-a1f0-46e9-9a34-9eafd9a3c801',
  brokenWhatsapp: '4ad00f0f-cefe-4db3-a5bc-833702155fc4',
};

describe('roteiro da Vox como passos', () => {
  it('lê o fluxo na ordem da ligação, com saídas e variáveis, sem expor URL nem token', () => {
    const { steps, variables } = scenarioSteps(json);
    expect(steps[0]).toMatchObject({
      id: IDS.call, kind: 'call', fields: { dialSeconds: 60, voicemailDetection: true },
    });
    expect(steps[0]!.next.map((item) => item.label).sort()).toEqual(['Atendeu', 'Caixa postal', 'Não atendeu']);

    const question = steps.find((step) => step.id === IDS.question)!;
    expect(question).toMatchObject({ kind: 'question', label: 'Saudação / Oferta' });
    expect(question.fields.text).toContain('{{first_name}}, tudo bem?');
    expect(question.fields.answers).toEqual([
      expect.objectContaining({ id: 'PORT 1', label: 'Sim', key: '1', phrases: expect.arrayContaining(['tenho interesse']) }),
      expect.objectContaining({ id: 'PORT 2', label: 'Não', key: '2' }),
    ]);
    expect(question.next.map((item) => item.label)).toEqual(
      expect.arrayContaining(['Respondeu “Sim”', 'Respondeu “Não”', 'Não respondeu ou não entendeu']),
    );

    expect(steps.find((step) => step.id === IDS.whatsapp)).toMatchObject({
      kind: 'whatsapp', fields: { destination: 'Número de WhatsApp 041-washington-xgng', valid: true },
    });
    expect(steps.find((step) => step.id === IDS.brokenWhatsapp)).toMatchObject({
      kind: 'whatsapp', fields: { valid: false }, warning: expect.stringContaining('formato quebrado'),
    });
    expect(variables).toEqual(['convenio', 'first_name', 'matricula', 'phone', 'saque']);
    expect(JSON.stringify(steps)).not.toMatch(/wa_hook|Bearer|exemplo\.test/);
  });

  it('recupera o texto de um corpo de WhatsApp quebrado e o corrige ao salvar', () => {
    const broken = readWhatsAppBody('{\n  "to": "{{phone}}",\n  "text": "Olá, {{first_name}}!\\n\\nSou da Acessus.,\n  "eventId": "{{phone}}-tentativa"\n}');
    expect(broken).toEqual({ valid: false, text: 'Olá, {{first_name}}!\n\nSou da Acessus.', values: { to: '{{phone}}', eventId: '{{phone}}-tentativa' } });

    const updated = applyScenarioChanges(json, [{ stepId: IDS.brokenWhatsapp, field: 'text', value: 'Oi {{first_name}}, tentei te ligar. Para sair, responda SAIR.' }]);
    const step = scenarioSteps(updated).steps.find((item) => item.id === IDS.brokenWhatsapp)!;
    expect(step.fields).toMatchObject({ valid: true, text: 'Oi {{first_name}}, tentei te ligar. Para sair, responda SAIR.' });
    expect(step.warning).toBeUndefined();
    const cell = (JSON.parse(updated) as { cells: Array<{ id: string; model: { json: { body: string; headers: unknown } } }> })
      .cells.find((item) => item.id === IDS.brokenWhatsapp)!;
    expect(JSON.parse(cell.model.json.body)).toEqual({
      to: '{{phone}}', text: 'Oi {{first_name}}, tentei te ligar. Para sair, responda SAIR.', eventId: '{{phone}}-{{inicio_chamada}}-tentativa',
    });
    // Cabeçalhos (com o token) continuam exatamente onde estavam.
    expect(cell.model.json.headers).toEqual([
      { name: 'Authorization', value: 'Bearer wa_hook_EXEMPLO' }, { name: 'Content-Type', value: 'application/json' },
    ]);
  });

  it('aplica só os campos permitidos e preserva o resto do grafo', () => {
    const updated = applyScenarioChanges(json, [
      { stepId: IDS.goodbye, field: 'text', value: 'Tudo bem! Obrigado pelo seu tempo.' },
      { stepId: IDS.call, field: 'dialSeconds', value: 45 },
      { stepId: IDS.question, field: 'answers.PORT 1.phrases', value: ['sim', 'quero'] },
    ]);
    const before = JSON.parse(json) as { cells: unknown[] };
    const after = JSON.parse(updated) as { cells: Array<{ id: string; model?: Record<string, unknown> }> };
    expect(after.cells).toHaveLength(before.cells.length);
    const { steps } = scenarioSteps(updated);
    expect(steps.find((step) => step.id === IDS.goodbye)!.fields.text).toBe('Tudo bem! Obrigado pelo seu tempo.');
    expect(steps.find((step) => step.id === IDS.call)!.fields.dialSeconds).toBe(45);
    const answers = steps.find((step) => step.id === IDS.question)!.fields.answers as Array<{ id: string; phrases: string[] }>;
    expect(answers.find((answer) => answer.id === 'PORT 1')!.phrases).toEqual(['sim', 'quero']);

    // Nada além dos três campos mudou.
    const strip = (cells: Array<{ id: string; model?: Record<string, unknown> }>) => JSON.stringify(cells.map((cell) => {
      if (!cell.model) return cell;
      const { ttsText: _t, dialingTime: _d, ports: _p, ...rest } = cell.model;
      return { ...cell, model: rest };
    }));
    expect(strip(after.cells)).toBe(strip(before.cells as typeof after.cells));
  });

  it('recusa campo que o passo não tem e valores fora do limite', () => {
    expect(() => applyScenarioChanges(json, [{ stepId: IDS.call, field: 'text', value: 'x' }])).toThrow(/não pode ser editado/);
    expect(() => applyScenarioChanges(json, [{ stepId: IDS.goodbye, field: 'text', value: '   ' }])).toThrow(/vazio/);
    expect(() => applyScenarioChanges(json, [{ stepId: IDS.call, field: 'dialSeconds', value: 500 }])).toThrow(/120/);
    expect(() => applyScenarioChanges(json, [{ stepId: 'não-existe', field: 'text', value: 'x' }])).toThrow(/Recarregue/);
    expect(() => applyScenarioChanges(json, [{ stepId: IDS.question, field: 'answers.PORT 9.phrases', value: ['x'] }])).toThrow(/não existe/);
  });
});

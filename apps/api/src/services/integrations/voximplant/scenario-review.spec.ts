import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { applyScenarioChanges, scenarioSteps } from './scenario';
import { applySuggestions, reviewScenario } from './scenario-review';

// Roteiro real da campanha (tokens e URLs trocados). As URLs do exemplo apontam para o webhook do LeadEngine.
const { json_full: json } = JSON.parse(readFileSync(join(__dirname, '__fixtures__/scenario-oferta.json'), 'utf8')) as { json_full: string };
const context = { companyName: 'Acessus Serviços Financeiros Ltda', pacingSeconds: 90, dailyCap: 80 };

const IDS = {
  call: '26edf9e7-c278-4593-a6c4-ec81af064a00',
  question: 'bb63f045-03b1-4223-905f-aa39ddcc991e',
  accepted: 'afcb61bf-a1f0-46e9-9a34-9eafd9a3c801',
  refused: '4155796e',
  broken: '4ad00f0f-cefe-4db3-a5bc-833702155fc4',
  second: '6302f3bc',
};
const full = (prefix: string) => (JSON.parse(json) as { cells: Array<{ id: string }> }).cells.find((cell) => cell.id.startsWith(prefix))!.id;
const codes = (source: string, ctx = context) => reviewScenario(source, ctx).map((issue) => `${issue.code}@${issue.stepId?.slice(0, 8) ?? '-'}`);

describe('diagnóstico do roteiro', () => {
  it('aponta, no roteiro real, o que as ligações mostraram: mensagens que não saem e contatos que não são chamados de novo', () => {
    const issues = reviewScenario(json, context);
    expect(issues.map((issue) => `${issue.severity}:${issue.code}@${issue.stepId?.slice(0, 8)}`)).toEqual([
      // Erros primeiro.
      'error:WHATSAPP_BODY_BROKEN@4ad00f0f',
      'error:WHATSAPP_FIRST_MESSAGE_RULES@4ad00f0f',
      'error:WHATSAPP_FIRST_MESSAGE_RULES@6302f3bc',
      'error:WHATSAPP_SECOND_MESSAGE@6302f3bc',
      'warning:CALL_RING_TOO_LONG@26edf9e7',
      'warning:NO_ANSWER_MARKED_SUCCESS@72dea112',
      'warning:SPEECH_MONEY_AS_NUMBER@bb63f045',
      'warning:WHATSAPP_ACCEPTED_NOT_PRIORITY@afcb61bf',
      'warning:WHATSAPP_AFTER_REFUSAL@4155796e',
      'tip:SPEECH_WITHOUT_PAUSES@bb63f045',
      'tip:WHATSAPP_NO_ANSWER_NOT_LOW@4ad00f0f',
      'tip:WHATSAPP_SAME_FOR_ANSWERED_AND_NOT@4ad00f0f',
    ]);
    // Nada do que é segredo aparece no diagnóstico.
    expect(JSON.stringify(issues)).not.toMatch(/wa_hook|Bearer|exemplo\.test/);
    // A segunda mensagem não tem o nome da empresa: é o 422 visto em todas as ligações não atendidas.
    expect(issues.find((issue) => issue.code === 'WHATSAPP_FIRST_MESSAGE_RULES' && issue.stepId === full(IDS.second))!.detail)
      .toContain('não traz o nome da empresa');
  });

  it('as sugestões são alterações que o editor aceita e, aplicadas, resolvem o problema', () => {
    const fixes = reviewScenario(json, context).flatMap((issue) => (issue.fix ? [issue] : []));
    // Juntar as duas mensagens de "não atendeu" na primeira e desligar a segunda.
    const second = fixes.find((issue) => issue.code === 'WHATSAPP_SECOND_MESSAGE')!;
    expect(second.fix!.changes.map((change) => change.field)).toEqual(['text', 'enabled']);
    const others = fixes.filter((issue) => !['WHATSAPP_SECOND_MESSAGE', 'WHATSAPP_BODY_BROKEN', 'WHATSAPP_FIRST_MESSAGE_RULES'].includes(issue.code));
    const fixed = applyScenarioChanges(json, [...second.fix!.changes, ...others.flatMap((issue) => issue.fix!.changes)]);

    const { steps } = scenarioSteps(fixed);
    const step = (id: string) => steps.find((item) => item.id === full(id))!;
    expect(step(IDS.broken).fields).toMatchObject({ valid: true, enabled: true });
    expect(step(IDS.broken).fields.text).toMatch(/^Olá, \{\{first_name\}\}! 😊\n\nTentei falar com você[\s\S]+matrícula \{\{matricula\}\}\.[\s\S]+responda SAIR\.$/);
    expect(step(IDS.second).fields).toMatchObject({ enabled: false });
    expect(step(IDS.accepted).fields).toMatchObject({ priority: 'high' });
    expect(step(IDS.refused).fields).toMatchObject({ enabled: false });
    expect(step(IDS.call).fields).toMatchObject({ dialSeconds: 30 });
    expect(step(IDS.question).fields.text).toContain('{{saque_extenso}}');

    // Sobra só o que depende do editor da Vox (estrutura) e a dica de pontuação.
    expect(codes(fixed)).toEqual([
      'NO_ANSWER_MARKED_SUCCESS@72dea112', 'SPEECH_WITHOUT_PAUSES@bb63f045', 'WHATSAPP_SAME_FOR_ANSWERED_AND_NOT@4ad00f0f',
    ]);
  });

  it('aplicar todas as sugestões de uma vez dá o mesmo que aplicar uma por vez: sobra só o que pede o editor da Vox', () => {
    const { json: improved, applied } = applySuggestions(json, context);
    expect(applied.map((issue) => issue.code)).toEqual([
      'WHATSAPP_BODY_BROKEN', 'WHATSAPP_FIRST_MESSAGE_RULES', 'WHATSAPP_SECOND_MESSAGE', 'CALL_RING_TOO_LONG',
      'SPEECH_MONEY_AS_NUMBER', 'WHATSAPP_ACCEPTED_NOT_PRIORITY', 'WHATSAPP_AFTER_REFUSAL', 'WHATSAPP_NO_ANSWER_NOT_LOW',
    ]);
    expect(codes(improved)).toEqual([
      'NO_ANSWER_MARKED_SUCCESS@72dea112', 'SPEECH_WITHOUT_PAUSES@bb63f045', 'WHATSAPP_SAME_FOR_ANSWERED_AND_NOT@4ad00f0f',
    ]);
    const steps = scenarioSteps(improved).steps;
    const field = (prefix: string) => steps.find((step) => step.id.startsWith(prefix))!.fields as Record<string, unknown>;
    // Uma mensagem só para quem não atendeu, válida, com empresa e SAIR, em prioridade baixa; a segunda desligada.
    expect(field(IDS.broken)).toMatchObject({ valid: true, enabled: true, priority: 'low' });
    expect(String(field(IDS.broken).text)).toContain('Acessus Serviços Financeiros Ltda');
    expect(String(field(IDS.broken).text)).toMatch(/SAIR/);
    expect(field(IDS.second)).toMatchObject({ enabled: false });
    expect(field(IDS.accepted)).toMatchObject({ priority: 'high', enabled: true });
    expect(field(IDS.refused)).toMatchObject({ enabled: false });
    expect(field(IDS.call)).toMatchObject({ dialSeconds: 30 });
    // Nada mais a aplicar: repetir não muda o roteiro.
    expect(applySuggestions(improved, context)).toEqual({ json: improved, applied: [] });
  });

  it('prioridade e "não enviar" vão no corpo da requisição, sem tocar em URL, cabeçalhos nem nas outras chaves', () => {
    const updated = applyScenarioChanges(json, [
      { stepId: full(IDS.accepted), field: 'priority', value: 'high' },
      { stepId: full(IDS.refused), field: 'enabled', value: false },
    ]);
    const cell = (id: string) => (JSON.parse(updated) as { cells: Array<{ id: string; model: { json: { body: string; headers: unknown; destination: unknown } } }> })
      .cells.find((item) => item.id === full(id))!;
    const before = (id: string) => (JSON.parse(json) as { cells: Array<{ id: string; model: { json: { body: string; headers: unknown; destination: unknown } } }> })
      .cells.find((item) => item.id === full(id))!;
    expect(JSON.parse(cell(IDS.accepted).model.json.body)).toEqual({ ...JSON.parse(before(IDS.accepted).model.json.body), priority: 'high' });
    expect(JSON.parse(cell(IDS.refused).model.json.body)).toEqual({ ...JSON.parse(before(IDS.refused).model.json.body), enabled: false });
    expect(cell(IDS.accepted).model.json.headers).toEqual(before(IDS.accepted).model.json.headers);
    expect(cell(IDS.accepted).model.json.destination).toEqual(before(IDS.accepted).model.json.destination);

    // Voltar ao padrão tira as chaves do corpo.
    const reverted = applyScenarioChanges(updated, [
      { stepId: full(IDS.accepted), field: 'priority', value: 'normal' },
      { stepId: full(IDS.refused), field: 'enabled', value: true },
    ]);
    expect(reverted).toBe(applyScenarioChanges(json, [
      { stepId: full(IDS.accepted), field: 'priority', value: 'normal' }, { stepId: full(IDS.refused), field: 'enabled', value: true },
    ]));
    expect(() => applyScenarioChanges(json, [{ stepId: full(IDS.accepted), field: 'priority', value: 'urgente' }])).toThrow();
  });

  it('requisição para outro serviço não recebe as regras nem as chaves do LeadEngine', () => {
    const foreign = json.replaceAll('/api/integrations/whatsapp/instances/041-washington-xgng/webhook', '/hooks/zap');
    expect(codes(foreign).filter((code) => code.startsWith('WHATSAPP_'))).toEqual([]);
    expect(scenarioSteps(foreign).steps.find((step) => step.id === full(IDS.accepted))!.fields).toMatchObject({ managed: false });
    expect(() => applyScenarioChanges(foreign, [{ stepId: full(IDS.accepted), field: 'priority', value: 'high' }])).toThrow(/não pode ser editado/);
  });

  it('avisa sobre teclas citadas sem resposta, frase repetida em duas respostas e caixa postal desligada', () => {
    const edited = applyScenarioChanges(json, [
      { stepId: IDS.question, field: 'retryText', value: 'Não entendi. Digite 1 para sim, 2 para não, ou 9 para falar com um atendente.' },
      { stepId: IDS.question, field: 'answers.PORT 2.phrases', value: ['Não', 'sim'] },
      { stepId: IDS.call, field: 'voicemailDetection', value: false },
    ]);
    const found = reviewScenario(edited, context);
    expect(found.find((issue) => issue.code === 'QUESTION_KEY_WITHOUT_ANSWER')!.title).toContain('tecla 9');
    expect(found.find((issue) => issue.code === 'QUESTION_PHRASE_IN_TWO_ANSWERS')!.detail).toContain('"sim" está em “Sim” e “Não”');
    expect(found.some((issue) => issue.code === 'CALL_NO_VOICEMAIL_DETECTION')).toBe(true);
    expect(found.some((issue) => issue.code === 'SPEECH_WITHOUT_PAUSES')).toBe(false);
  });

  it('sem o nome da empresa configurado, diz onde preencher', () => {
    const issue = reviewScenario(json, { ...context, companyName: null }).find((item) => item.code === 'WHATSAPP_FIRST_MESSAGE_RULES')!;
    expect(issue.detail).toContain('ainda não foi preenchido');
  });
});

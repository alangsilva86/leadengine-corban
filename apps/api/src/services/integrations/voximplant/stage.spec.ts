import { describe, expect, it } from 'vitest';
import { STAGES, callStage } from './stage';

describe('callStage', () => {
  it('não atendida é qualquer resultado diferente de atendida, mesmo com a anotação de falha do roteiro', () => {
    expect(callStage('No_Answer', { confirmou_interesse: 'Falha' })).toBe('not_answered');
    expect(callStage('Call_Busy', {})).toBe('not_answered');
    expect(callStage(null, null)).toBe('not_answered');
  });

  it('caixa postal vem do resultado da Vox ou da anotação do roteiro', () => {
    expect(callStage('AMD', null)).toBe('voicemail');
    expect(callStage('Call_Answered', { caixa_postal: ' Sim ' })).toBe('voicemail');
  });

  it('atendida sem resposta anotada é quem desligou antes de a pergunta terminar', () => {
    expect(callStage('Call_Answered', null)).toBe('hung_up');
    expect(callStage('Call_Answered', { first_name: 'ANA', confirmou_interesse: '  ' })).toBe('hung_up');
  });

  it('separa aceite, recusa e resposta não entendida', () => {
    expect(callStage('Call_Answered', { confirmou_interesse: 'Sim' })).toBe('accepted');
    expect(callStage('Call_Answered', { confirmou_interesse: 'Não tem interesse' })).toBe('refused');
    expect(callStage('Call_Answered', { confirmou_interesse: 'nao' })).toBe('refused');
    expect(callStage('Call_Answered', { confirmou_interesse: 'FALHA' })).toBe('no_response');
  });

  it('anotação que o painel não conhece fica como atendida, sem inventar etapa', () => {
    expect(callStage('Call_Answered', { confirmou_interesse: 'Talvez' })).toBe('answered');
    expect(callStage('Call_Answered', { confirmou_interesse: 7 })).toBe('hung_up');
  });

  it('toda etapa devolvida está na lista que as estatísticas usam', () => {
    const seen = [
      callStage('No_Answer', null),
      callStage('AMD', null),
      callStage('Call_Answered', null),
      callStage('Call_Answered', { confirmou_interesse: 'Falha' }),
      callStage('Call_Answered', { confirmou_interesse: 'Não' }),
      callStage('Call_Answered', { confirmou_interesse: 'Sim' }),
      callStage('Call_Answered', { confirmou_interesse: 'Outro' }),
    ];
    expect(seen).toEqual([...STAGES]);
  });
});

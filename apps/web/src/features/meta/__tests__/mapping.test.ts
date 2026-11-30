import { describe, expect, it } from 'vitest';

import { applyTargetChoice, CUSTOM_TARGET_OPTION, mappingBadge, mergeMapping, validateMapping } from '../lib/mapping';
import { buildForm } from './fixtures';

const { questions } = buildForm();

describe('mapeamento de campos', () => {
  it('exige Nome e Telefone para ligar', () => {
    const empty = validateMapping({}, questions);
    expect(empty.canEnable).toBe(false);
    expect(empty.canSave).toBe(true);
    expect(empty.messages).toEqual(['Escolha qual pergunta é o Nome e qual é o Telefone.']);

    const ok = validateMapping(
      {
        full_name: { target: 'contact.fullName', origin: 'auto' },
        phone_number: { target: 'contact.phone', origin: 'auto' },
      },
      questions,
    );
    expect(ok.canEnable).toBe(true);
    expect(ok.messages).toEqual([]);
  });

  it('aceita Primeiro nome no lugar de Nome completo', () => {
    const result = validateMapping(
      { full_name: { target: 'contact.firstName', origin: 'manual' }, phone_number: { target: 'contact.phone', origin: 'manual' } },
      questions,
    );
    expect(result.canEnable).toBe(true);
  });

  it('não deixa duas perguntas no mesmo campo do contato', () => {
    const result = validateMapping(
      {
        full_name: { target: 'contact.fullName', origin: 'auto' },
        phone_number: { target: 'contact.phone', origin: 'auto' },
        cpf: { target: 'contact.phone', origin: 'manual' },
      },
      questions,
    );
    expect(result.canSave).toBe(false);
    expect(result.conflictKeys).toEqual(new Set(['phone_number', 'cpf']));
    expect(result.messages).toContain('Mais de uma pergunta está indo para Telefone. Deixe só uma.');
    expect(mappingBadge({ target: 'contact.phone', origin: 'auto' }, { conflict: true })).toEqual({ label: 'Revisar', tone: 'warning' });
  });

  it('selos: Automático, Sugerido, Revisar e nenhum para escolha manual', () => {
    expect(mappingBadge({ target: 'contact.phone', origin: 'auto' })?.label).toBe('Automático');
    expect(mappingBadge({ target: 'contact.document', origin: 'suggested' })?.label).toBe('Sugerido');
    expect(mappingBadge(undefined)?.label).toBe('Revisar');
    expect(mappingBadge({ target: 'ignore', origin: 'manual' })).toBeNull();
  });

  it('a sugestão completa sem sobrescrever o que já foi escolhido', () => {
    const merged = mergeMapping(
      questions,
      { full_name: { target: 'contact.firstName', origin: 'manual' } },
      { full_name: { target: 'contact.fullName', origin: 'auto' }, cpf: { target: 'contact.document', origin: 'suggested' } },
    );
    expect(merged.full_name).toEqual({ target: 'contact.firstName', origin: 'manual' });
    expect(merged.cpf).toEqual({ target: 'contact.document', origin: 'suggested' });
    expect(merged.phone_number).toBeUndefined();
  });

  it('campo personalizado usa a chave da pergunta', () => {
    const next = applyTargetChoice({}, 'Qual é o seu órgão?', CUSTOM_TARGET_OPTION);
    expect(next['Qual é o seu órgão?']).toEqual({ target: 'custom.qual_e_o_seu_orgao', origin: 'manual' });
  });
});

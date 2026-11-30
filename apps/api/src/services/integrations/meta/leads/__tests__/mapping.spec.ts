import { describe, expect, it } from 'vitest';

import {
  applyFieldMapping,
  completeFieldMapping,
  isValidCpf,
  isValidTarget,
  normalizeLeadEmail,
  normalizeLeadPhone,
  parseBirthDate,
  parseFieldMapping,
  suggestFieldMapping,
  type FieldMapping,
} from '../mapping';
import { CPF_A, MAPPING, QUESTIONS } from './helpers';

const q = (key: string, label: string, type = 'CUSTOM') => ({ key, label, type });

describe('suggestFieldMapping', () => {
  it.each([
    [q('full_name', 'Full name', 'FULL_NAME'), 'contact.fullName', 'auto'],
    [q('first_name', 'First name', 'FIRST_NAME'), 'contact.firstName', 'auto'],
    [q('last_name', 'Sobrenome', 'LAST_NAME'), 'contact.lastName', 'auto'],
    [q('email', 'E-mail', 'EMAIL'), 'contact.email', 'auto'],
    [q('phone_number', 'Telefone', 'PHONE'), 'contact.phone', 'auto'],
    [q('date_of_birth', 'Data de nascimento', 'DOB'), 'contact.birthDate', 'auto'],
    [q('city', 'Cidade', 'CITY'), 'contact.city', 'auto'],
    [q('state', 'Estado', 'STATE'), 'contact.state', 'auto'],
    [q('zip_code', 'CEP', 'ZIP'), 'custom.zipCode', 'auto'],
    [q('cpf_meta', 'CPF', 'ID_CPF'), 'contact.document', 'auto'],
    [q('documento', 'Documento', 'NATIONAL_ID'), 'contact.document', 'auto'],
    // Chave padrão sem tipo conhecido.
    [q('phone_number', 'Seu número'), 'contact.phone', 'auto'],
    [q('company_name', 'Empresa', 'COMPANY_NAME'), 'custom.employer', 'auto'],
  ])('tipo/chave padrão %j → %s (%s)', (question, target, origin) => {
    expect(suggestFieldMapping([question])[question.key]).toEqual({ target, origin });
  });

  it.each([
    ['Qual é o seu CPF?', 'contact.document'],
    ['C.P.F. do titular', 'ignore'],
    ['cpf', 'contact.document'],
    ['Número do Benefício (NB)', 'custom.benefitNumber'],
    ['NÚMERO DO BENEFÍCIO', 'custom.benefitNumber'],
    ['Informe o NB', 'custom.benefitNumber'],
    ['Data de Nascimento', 'contact.birthDate'],
    ['Quando você nasceu?', 'contact.birthDate'],
    ['Seu WhatsApp', 'contact.phone'],
    ['Celular com DDD', 'contact.phone'],
    ['Telefone para contato', 'contact.phone'],
    ['Convênio', 'custom.agreement'],
    ['Órgão pagador', 'custom.agreement'],
    ['Empregador', 'custom.employer'],
    ['Nome da empresa onde trabalha', 'custom.employer'],
    ['Você é beneficiário do INSS?', 'ignore'],
    ['Qual o melhor horário?', 'ignore'],
  ])('rótulo "%s" → %s (sugerido)', (label, target) => {
    expect(suggestFieldMapping([q('pergunta', label)]).pergunta).toEqual({ target, origin: 'suggested' });
  });

  it('um destino de contato por pergunta: o tipo padrão vence a heurística', () => {
    const mapping = suggestFieldMapping([q('whats', 'Seu WhatsApp'), q('phone_number', 'Telefone', 'PHONE'), q('cel', 'Celular')]);
    expect(mapping.phone_number).toEqual({ target: 'contact.phone', origin: 'auto' });
    expect(mapping.whats).toEqual({ target: 'ignore', origin: 'suggested' });
    expect(mapping.cel).toEqual({ target: 'ignore', origin: 'suggested' });
  });

  it('completa o mapeamento sem sobrescrever escolhas', () => {
    const current: FieldMapping = { cpf: { target: 'custom.cpfConjuge', origin: 'manual' }, phone_number: { target: 'contact.phone', origin: 'manual' } };
    const merged = completeFieldMapping([...QUESTIONS, q('whats', 'WhatsApp')], current);
    expect(merged.cpf).toEqual({ target: 'custom.cpfConjuge', origin: 'manual' });
    expect(merged.full_name).toEqual({ target: 'contact.fullName', origin: 'auto' });
    expect(merged.whats).toEqual({ target: 'ignore', origin: 'suggested' });
  });

  it('valida destinos e descarta entradas malformadas', () => {
    expect(isValidTarget('custom.benefitNumber')).toBe(true);
    expect(isValidTarget('custom.qual_o_seu_convenio')).toBe(true);
    expect(isValidTarget('contact.password')).toBe(false);
    expect(isValidTarget('custom.')).toBe(false);
    expect(parseFieldMapping({ a: { target: 'contact.phone', origin: 'auto' }, b: { target: 'x' }, c: null })).toEqual({
      a: { target: 'contact.phone', origin: 'auto' },
    });
  });
});

describe('normalização', () => {
  it.each([
    [CPF_A, true],
    ['529.982.247-25', true],
    ['529.982.247-24', false],
    ['111.111.111-11', false],
    ['1234567890', false],
    ['', false],
  ])('CPF %s → %s', (cpf, valid) => {
    expect(isValidCpf(cpf)).toBe(valid);
  });

  it.each([
    ['+55 11 98888-7777', '+5511988887777'],
    ['(11) 98888-7777', '+5511988887777'],
    ['11988887777', '+5511988887777'],
    ['5511988887777', '+5511988887777'],
    ['011 98888-7777', '+5511988887777'],
    // Celular antigo sem o nono dígito.
    ['+55 11 8888-7777', '+5511988887777'],
    ['(11) 3333-4444', '+551133334444'],
    ['+1 415 555 0100', '+14155550100'],
    ['123', null],
  ])('telefone %s → %s', (raw, expected) => {
    expect(normalizeLeadPhone(raw)?.e164 ?? null).toBe(expected);
  });

  it('e-mail em minúsculas; inválido vira null', () => {
    expect(normalizeLeadEmail('  Maria.Silva@Exemplo.COM.br ')).toBe('maria.silva@exemplo.com.br');
    expect(normalizeLeadEmail('maria@')).toBeNull();
  });

  it.each([
    ['1958-03-21', 'pt_BR', '1958-03-21'],
    ['21/03/1958', 'pt_BR', '1958-03-21'],
    ['03/21/1958', 'en_US', '1958-03-21'],
    ['05/04/1958', 'pt_BR', '1958-04-05'],
    ['05/04/1958', 'en_US', '1958-05-04'],
    ['31/02/1958', 'pt_BR', null],
    ['ontem', 'pt_BR', null],
  ])('nascimento %s (%s) → %s', (raw, locale, expected) => {
    expect(parseBirthDate(raw, locale)?.toISOString().slice(0, 10) ?? null).toBe(expected);
  });
});

describe('applyFieldMapping', () => {
  it('aplica o mapeamento e guarda todas as respostas', () => {
    const mapped = applyFieldMapping({
      fieldData: [
        { name: 'full_name', values: ['  Maria   da Silva '] },
        { name: 'phone_number', values: ['+5511988887777'] },
        { name: 'email', values: ['MARIA@EXEMPLO.COM'] },
        { name: 'cpf', values: ['529.982.247-25'] },
        { name: 'nb', values: ['123.456.789-0'] },
        { name: 'data_nasc', values: ['21/03/1958'] },
        { name: 'extra', values: ['sim'] },
      ],
      questions: QUESTIONS,
      mapping: MAPPING as FieldMapping,
      locale: 'pt_BR',
    });
    expect(mapped).toMatchObject({
      fullName: 'Maria da Silva',
      phone: { e164: '+5511988887777', digits: '5511988887777' },
      email: 'maria@exemplo.com',
      cpf: CPF_A,
      invalidCpf: null,
      leadCustom: { benefitNumber: '123.456.789-0' },
    });
    expect(mapped.birthDate?.toISOString().slice(0, 10)).toBe('1958-03-21');
    expect(mapped.answers).toHaveLength(7);
    expect(mapped.answers[6]).toEqual({ key: 'extra', label: 'extra', value: 'sim' });
  });

  it('CPF inválido e telefone ilegível ficam separados para revisão; nome montado das partes', () => {
    const mapped = applyFieldMapping({
      fieldData: [
        { name: 'first', values: ['João'] },
        { name: 'last', values: ['Souza'] },
        { name: 'doc', values: ['123.456.789-00'] },
        { name: 'tel', values: ['abc'] },
      ],
      questions: [],
      mapping: {
        first: { target: 'contact.firstName', origin: 'auto' },
        last: { target: 'contact.lastName', origin: 'auto' },
        doc: { target: 'contact.document', origin: 'manual' },
        tel: { target: 'contact.phone', origin: 'manual' },
      },
    });
    expect(mapped.fullName).toBe('João Souza');
    expect(mapped.cpf).toBeNull();
    expect(mapped.invalidCpf).toBe('12345678900');
    expect(mapped.phone).toBeNull();
    expect(mapped.rawLeftovers).toEqual({ telefoneInformado: 'abc' });
  });
});

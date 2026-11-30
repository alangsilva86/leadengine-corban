import { describe, expect, it } from 'vitest';

import { cleanCnpj, isValidCnpj, maskCnpj } from '../cnpj.js';
import {
  buildConsentPayload,
  buildInssPayload,
  dateInputToIso,
  findActiveConsent,
  findActiveLegitimateInterest,
  legalBasisLabel,
  parseDateInput,
  validateConsent,
  validateInss,
} from '../consent.js';
import { checkFirstMessage, fillPendingPlaceholders } from '../firstMessageCompliance.js';
import { deriveNumberHealth, formatRate, resolveNewNumberWindow } from '../numberHealth.js';
import {
  DEFAULT_FIRST_MESSAGE_TEMPLATE,
  formToSettings,
  settingsToForm,
  validateSettingsForm,
} from '../settingsForm.js';
import { normalizeBrazilianPhone, parseSuppressionFile } from '../suppressionCsv.js';

const NOW = new Date(2026, 10, 25, 10, 0, 0);

describe('CNPJ', () => {
  it('masks and validates numeric and alphanumeric CNPJ', () => {
    expect(maskCnpj('11222333000181')).toBe('11.222.333/0001-81');
    expect(maskCnpj('112223')).toBe('11.222.3');
    expect(isValidCnpj('11.222.333/0001-81')).toBe(true);
    expect(isValidCnpj('11.222.333/0001-82')).toBe(false);
    expect(isValidCnpj('00000000000000')).toBe(false);
    // Exemplo oficial da Receita para o CNPJ alfanumérico.
    expect(isValidCnpj('12.ABC.345/01DE-35')).toBe(true);
    expect(cleanCnpj('12.abc.345/01de-35')).toBe('12ABC34501DE35');
  });
});

describe('consent', () => {
  const valid = { sourceType: 'DIRECT', source: 'Site', collectedAt: '2026-11-20', consentText: 'Aceito contato', evidenceUrl: '' };

  it('validates required fields, future dates and evidence links', () => {
    expect(validateConsent(valid, { now: NOW })).toEqual({});
    const errors = validateConsent({ ...valid, source: ' ', collectedAt: '2026-12-01', consentText: '', evidenceUrl: 'ftp://x' }, { now: NOW });
    expect(Object.keys(errors).sort()).toEqual(['collectedAt', 'consentText', 'evidenceUrl', 'source']);
  });

  it('builds the POST body with legal basis fixed to CONSENT', () => {
    const payload = buildConsentPayload({ ...valid, evidenceUrl: 'https://prova.example/1' });
    expect(payload).toMatchObject({ legalBasis: 'CONSENT', sourceType: 'DIRECT', source: 'Site', consentText: 'Aceito contato', evidenceUrl: 'https://prova.example/1' });
    expect(new Date(payload.collectedAt).getDate()).toBe(20);
    expect(buildConsentPayload(valid)).not.toHaveProperty('evidenceUrl');
  });

  it('only sends the opt-out reversal acknowledgement when explicitly given', () => {
    expect(buildConsentPayload(valid)).not.toHaveProperty('acknowledgeOptOutReversal');
    expect(buildConsentPayload(valid, { acknowledgeOptOutReversal: true })).toMatchObject({ acknowledgeOptOutReversal: true });
  });

  it('applies the INSS 180-day and direct-consent rules', () => {
    expect(validateInss({ isBeneficiary: '' }).errors.isBeneficiary).toBeTruthy();
    expect(validateInss({ isBeneficiary: 'yes', grantedAt: '' }).errors.grantedAt).toBeTruthy();
    expect(validateInss({ isBeneficiary: 'no' }, { now: NOW }).blockers).toEqual([]);
    const recent = validateInss({ isBeneficiary: 'yes', grantedAt: '2026-09-01' }, { sourceType: 'PARTNER', now: NOW });
    expect(recent.blockers).toHaveLength(2);
    expect(recent.blockers[0]).toContain('28/02/2027');
    expect(validateInss({ isBeneficiary: 'yes', grantedAt: '2026-01-10' }, { sourceType: 'DIRECT', now: NOW }).blockers).toEqual([]);
    expect(buildInssPayload({ isBeneficiary: 'no', grantedAt: '2026-01-10' })).toEqual({ isInssBeneficiary: false, inssBenefitGrantedAt: null });
    expect(buildInssPayload({ isBeneficiary: 'yes', grantedAt: '2026-01-10' }).isInssBeneficiary).toBe(true);
  });

  it('finds the latest active consent and rejects bad dates', () => {
    const records = [
      { id: 'a', legalBasis: 'CONSENT', source: 'x', collectedAt: '2026-01-01', consentText: 't', createdAt: '2026-01-01' },
      { id: 'b', legalBasis: 'CONSENT', source: 'x', collectedAt: '2026-02-01', consentText: 't', createdAt: '2026-02-01', revokedAt: '2026-03-01' },
      { id: 'c', legalBasis: 'LEGITIMATE_INTEREST', source: 'x', collectedAt: '2026-04-01', consentText: 't', createdAt: '2026-04-01' },
    ];
    expect(findActiveConsent(records)?.id).toBe('a');
    expect(parseDateInput('2026-02-31')).toBeNull();
    // Hoje, antes do meio-dia: nunca manda horário no futuro (a API recusa).
    const morning = new Date(2026, 10, 25, 8, 30);
    expect(dateInputToIso('2026-11-25', morning)).toBe(morning.toISOString());
    expect(new Date(dateInputToIso('2026-11-20', morning)).getHours()).toBe(12);
    // Hoje, à tarde: "agora" (não o meio-dia), para valer depois de um "SAIR" recebido hoje de manhã.
    const afternoon = new Date(2026, 10, 25, 16, 45);
    expect(dateInputToIso('2026-11-25', afternoon)).toBe(afternoon.toISOString());
  });
});

describe('first message compliance', () => {
  it('checks identification, SAIR, links and pending placeholders', () => {
    const ok = checkFirstMessage('Olá, aqui é Ana, da Crédito Fácil. Se não quiser receber, responda SAIR.', { companyName: 'Crédito Fácil' });
    expect(ok.passed).toBe(true);
    const bad = checkFirstMessage('Oi! Veja www.oferta.com.br e {{motivo}}', { companyName: 'Crédito Fácil' });
    expect(bad.passed).toBe(false);
    expect(Object.fromEntries(bad.items.map((item) => [item.id, item.ok]))).toEqual({
      identity: false,
      'opt-out': false,
      'no-links': false,
      filled: false,
    });
  });

  it('uses the same link and SAIR rules as the API (services/outreach/content.ts)', () => {
    const company = { companyName: 'Crédito Fácil' };
    const linkOk = (text) => checkFirstMessage(text, company).items.find((item) => item.id === 'no-links').ok;
    const sairOk = (text) => checkFirstMessage(text, company).items.find((item) => item.id === 'opt-out').ok;
    // Extensões que a API recusa precisam ser recusadas aqui também.
    expect(linkOk('Veja credito.dev agora')).toBe(false);
    expect(linkOk('Acesse empresa.page/simulacao')).toBe(false);
    expect(linkOk('Fale com a Crédito Fácil (CNPJ 12.345.678/0001-90).')).toBe(true);
    expect(sairOk('Responda SAIR!')).toBe(true);
    expect(sairOk('Para não receber mais, responda "sair".')).toBe(true);
    expect(sairOk('Você sairá ganhando')).toBe(false);
  });

  it('does not block identification when the company name is unknown', () => {
    const result = checkFirstMessage('Olá! Responda SAIR para não receber.', {});
    expect(result.items.find((item) => item.id === 'identity').ok).toBeNull();
    expect(result.passed).toBe(true);
  });

  it('treats the API "[motivo]" markers as pending fields', () => {
    const text = 'Olá, aqui é a Crédito Fácil. Estou falando porque [motivo]. Por [origem]. Responda SAIR.';
    expect(checkFirstMessage(text, { companyName: 'Crédito Fácil' }).passed).toBe(false);
    const filled = fillPendingPlaceholders(text, { motivo: 'pediu simulação', origem: 'site' });
    expect(filled).toBe('Olá, aqui é a Crédito Fácil. Estou falando porque pediu simulação. Por site. Responda SAIR.');
    expect(checkFirstMessage(filled, { companyName: 'Crédito Fácil' }).passed).toBe(true);
    expect(checkFirstMessage('Crédito Fácil [Promoção] responda SAIR', { companyName: 'Crédito Fácil' }).passed).toBe(true);
  });

  it('fills placeholders left open by the preview', () => {
    expect(fillPendingPlaceholders('porque {{motivo}}. Por {{origem}}.', { motivo: 'pediu simulação', origem: '' })).toBe(
      'porque pediu simulação. Por {{origem}}.',
    );
  });
});

describe('settings form', () => {
  it('maps API settings to the form and back, keeping unknown limits', () => {
    const form = settingsToForm({
      enabled: false,
      identity: { companyName: 'Crédito Fácil', cnpj: '11222333000181', partnerBank: 'Banco X' },
      contactHours: { weekdays: ['09:00', '17:00'], saturday: null },
      limits: { dailyCap: 40, pacingSeconds: 90, somethingElse: 3 },
    });
    expect(form.limits.pacingSeconds).toBe('');
    expect(form.contactHours.saturday).toBeNull();
    expect(form.identity.cnpj).toBe('11.222.333/0001-81');
    expect(form.firstMessageTemplate).toBe(DEFAULT_FIRST_MESSAGE_TEMPLATE);
    expect(form.limits.dailyCap).toBe('40');
    const payload = formToSettings({ ...form, enabled: true });
    expect(payload.limits).toEqual({ somethingElse: 3, dailyCap: 40, tenantDailyCap: 80, pacingSeconds: 90, newNumberHours: 72, followUpHours: 72, cooldownDays: 90 });
    expect(payload.identity.cnpj).toBe('11.222.333/0001-81');
    expect(payload.contactHours).toEqual({ weekdays: ['09:00', '17:00'], saturday: null });
    expect(validateSettingsForm({ ...form, enabled: false })).toEqual({});
  });

  it('requires identity to enable and only allows stricter limits/hours', () => {
    const form = settingsToForm({ enabled: true });
    const errors = validateSettingsForm({
      ...form,
      contactHours: { weekdays: ['08:00', '18:00'], saturday: ['10:00', '09:00'] },
      limits: { ...form.limits, dailyCap: '120', pacingSeconds: '30' },
      firstMessageTemplate: 'Oi da {{empresa}}, veja https://x.com',
    });
    expect(Object.keys(errors).sort()).toEqual(
      [
        'contactHours.saturday',
        'contactHours.weekdays',
        'firstMessageTemplate',
        'identity.cnpj',
        'identity.companyName',
        'identity.partnerBank',
        'limits.dailyCap',
        'limits.pacingSeconds',
      ].sort(),
    );
  });
});

describe('suppression CSV', () => {
  it('normalizes Brazilian phones and reads a phone column', () => {
    expect(normalizeBrazilianPhone('(11) 98765-4321')).toBe('+5511987654321');
    expect(normalizeBrazilianPhone('123')).toBeNull();
    const parsed = parseSuppressionFile('nome;telefone\nAna;(11) 98765-4321\nBia;11987654321\nCaio;sem telefone\n');
    expect(parsed).toEqual({ phones: ['+5511987654321'], invalidRows: 1, duplicateRows: 1 });
    expect(parseSuppressionFile('5511987654321\n21 3333-4444\n').phones).toEqual(['+5511987654321', '+552133334444']);
  });
});

describe('number health', () => {
  const base = { firstContactsToday: 5, dailyLimit: 20, capStatus: 'NONE', replyRate7d: 0.18, firstConnectedAt: '2026-01-01T00:00:00Z' };

  it('derives the state with hard stops first', () => {
    expect(deriveNumberHealth(base, { now: NOW.getTime() })).toMatchObject({ tone: 'success', usage: '5 de 20 primeiros contatos hoje' });
    expect(deriveNumberHealth({ ...base, hardStop: { reason: 'BANNED', until: null }, paused: { reason: 'LOW_REPLY_RATE' } }).tone).toBe('danger');
    expect(deriveNumberHealth({ ...base, paused: { reason: 'LOW_REPLY_RATE', until: null } }).label).toBe('Pausado');
    expect(deriveNumberHealth({ ...base, firstContactsToday: 20 }, { now: NOW.getTime() }).label).toBe('Limite de hoje');
    expect(deriveNumberHealth({ ...base, firstConnectedAt: new Date(NOW.getTime() - 3600_000).toISOString() }, { now: NOW.getTime() }).label).toBe(
      'Número novo',
    );
    expect(formatRate(0.18)).toBe('18%');
  });

  it('shows "sem previsão" for open-ended pauses, the reset time and the disabled state', () => {
    expect(deriveNumberHealth({ ...base, paused: { reason: 'REACHOUT_TIMELOCK', until: null } }, { now: NOW.getTime() }).until).toBe(
      'Sem previsão de liberação',
    );
    expect(
      deriveNumberHealth(
        { ...base, firstContactsToday: 20, budget: { resetAt: new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + 1).toISOString() } },
        { now: NOW.getTime() },
      ).until,
    ).toBe('Renova amanhã 00:00');
    // Desligado: pausas não importam (só respostas); bloqueio total continua valendo.
    expect(
      deriveNumberHealth({ ...base, outreachEnabled: false, paused: { reason: 'LOW_REPLY_RATE', until: null } }, { now: NOW.getTime() }),
    ).toMatchObject({ label: 'Só respostas', usage: null });
    expect(deriveNumberHealth({ ...base, outreachEnabled: false, hardStop: { reason: 'BANNED', until: null } }).tone).toBe('danger');
    expect(formatRate(null)).toBeNull();
  });

  describe('número novo', () => {
    const at = (hoursFromNow) => new Date(NOW.getTime() + hoursFromNow * 3_600_000).toISOString();

    it('usa as horas e a data informadas pela API', () => {
      const health = deriveNumberHealth(
        { ...base, firstConnectedAt: at(-1), newNumberHours: 120, newNumberUntil: new Date(2026, 10, 27, 15, 30).toISOString() },
        { now: NOW.getTime() },
      );
      expect(health).toMatchObject({
        tone: 'info',
        label: 'Número novo',
        description: 'Nas primeiras 120 h o número só responde a quem escrever.',
        until: 'Primeiros contatos liberados: sex 15:30',
      });
      // Prazo já vencido segundo a API: não é mais número novo, mesmo conectado há pouco.
      expect(
        deriveNumberHealth({ ...base, firstConnectedAt: at(-1), newNumberHours: 120, newNumberUntil: at(-0.5) }, { now: NOW.getTime() }).label,
      ).toBe('Saudável');
    });

    it('com a data da primeira conexão desconhecida (newNumberUntil: null), explica sem prometer data', () => {
      const health = deriveNumberHealth({ ...base, firstConnectedAt: null, newNumberHours: 48, newNumberUntil: null }, { now: NOW.getTime() });
      expect(health.label).toBe('Número novo');
      expect(health.until).toBeNull();
      expect(health.description).toMatch(/ainda não sabemos quando o número conectou/i);
      expect(health.description).toContain('48 h');
      expect(resolveNewNumberWindow({ newNumberHours: 48, newNumberUntil: null })).toEqual({ hours: 48, until: null, unknownStart: true });
    });

    it('API antiga (sem os campos): 72 h a partir de firstConnectedAt', () => {
      const fresh = deriveNumberHealth({ ...base, firstConnectedAt: at(-1) }, { now: NOW.getTime() });
      expect(fresh).toMatchObject({ label: 'Número novo', description: 'Nas primeiras 72 h o número só responde a quem escrever.' });
      expect(fresh.until).toBe('Primeiros contatos liberados: sáb 09:00');
      expect(deriveNumberHealth({ ...base, firstConnectedAt: at(-73) }, { now: NOW.getTime() }).label).toBe('Saudável');
      // Sem data nenhuma (API antiga): não marca como novo.
      expect(deriveNumberHealth({ ...base, firstConnectedAt: null }, { now: NOW.getTime() }).label).toBe('Saudável');
    });
  });
});

describe('base legal: legítimo interesse dos leads do Margens', () => {
  it('formulário: lê ligado/referência e quem ligou, envia só enabled + referência e exige a referência para ligar', () => {
    const empty = settingsToForm({});
    expect(empty.legitimateInterest).toEqual({
      enabled: false,
      reference: '',
      enabledAt: null,
      enabledByName: null,
      disabledAt: null,
      disabledByName: null,
    });
    expect(formToSettings(empty).legalBasis).toEqual({ legitimateInterest: { enabled: false, reference: null } });

    const form = settingsToForm({
      legalBasis: {
        legitimateInterest: { enabled: true, reference: 'Parecer 12/2026', enabledAt: '2026-11-24T17:05:00.000Z', enabledById: 'u1', enabledByName: 'Alan' },
      },
    });
    expect(form.legitimateInterest).toMatchObject({ enabled: true, reference: 'Parecer 12/2026', enabledByName: 'Alan' });
    expect(formToSettings(form).legalBasis).toEqual({ legitimateInterest: { enabled: true, reference: 'Parecer 12/2026' } });

    const missing = validateSettingsForm({ ...form, legitimateInterest: { ...form.legitimateInterest, reference: '   ' } });
    expect(missing['legalBasis.legitimateInterest.reference']).toBe('Informe a referência do parecer jurídico para ligar.');
    const tooLong = validateSettingsForm({ ...form, legitimateInterest: { ...form.legitimateInterest, reference: 'x'.repeat(301) } });
    expect(tooLong['legalBasis.legitimateInterest.reference']).toMatch(/300 caracteres/);
    // Desligado, a referência pode ficar em branco.
    expect(validateSettingsForm({ ...empty })).not.toHaveProperty(['legalBasis.legitimateInterest.reference']);
  });

  it('registro de legítimo interesse: rótulo próprio e só vale com a configuração ligada, da integração e do telefone atual', () => {
    const record = {
      id: 'li-1',
      legalBasis: 'LEGITIMATE_INTEREST',
      sourceType: 'PARTNER',
      margensLegitimateInterest: true,
      validForCurrentPhone: true,
      revokedAt: null,
      createdAt: '2026-11-24T12:00:00.000Z',
    };
    expect(legalBasisLabel('LEGITIMATE_INTEREST')).toBe('Legítimo interesse (Margens)');
    expect(legalBasisLabel('CONSENT')).toBe('Consentimento');
    expect(findActiveLegitimateInterest([record])).toBeNull();
    expect(findActiveLegitimateInterest([record], { enabled: true })?.id).toBe('li-1');
    for (const override of [{ revokedAt: '2026-11-25T00:00:00.000Z' }, { validForCurrentPhone: false }, { margensLegitimateInterest: false }]) {
      expect(findActiveLegitimateInterest([{ ...record, ...override }], { enabled: true })).toBeNull();
    }
    // Nunca é confundido com consentimento.
    expect(findActiveConsent([record])).toBeNull();
  });
});


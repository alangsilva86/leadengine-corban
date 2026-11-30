import { describe, expect, it } from 'vitest';

import {
  describeMissingItems,
  describeRestrictionReason,
  extractApiErrorInfo,
  formatDuration,
  formatMoment,
  isOutreachErrorCode,
  OUTREACH_ERROR_CODES,
  resolveOutreachErrorCopy,
} from '../outreach-errors.js';
import { getFriendlyErrorMessage } from '../errors.js';

// Quarta-feira, 25/11/2026 10:00 (horário local).
const NOW = new Date(2026, 10, 25, 10, 0, 0);

describe('outreach error copy', () => {
  it('has pt-BR copy for every contract code, none looking like a connection error', () => {
    expect(OUTREACH_ERROR_CODES).toHaveLength(16);
    for (const code of OUTREACH_ERROR_CODES) {
      expect(code.startsWith('INSTANCE_') || code.startsWith('BROKER_')).toBe(false);
      const copy = resolveOutreachErrorCopy(code, null, { now: NOW });
      expect(copy).toMatchObject({ code, kind: 'policy', retryable: false });
      expect(copy.title).toEqual(expect.any(String));
      expect(copy.description).toEqual(expect.any(String));
      expect(copy.description).not.toMatch(/você errou|culpa/i);
    }
  });

  it('recognizes codes regardless of casing and ignores others', () => {
    expect(isOutreachErrorCode(' outreach_pacing ')).toBe(true);
    expect(isOutreachErrorCode('BROKER_TIMEOUT')).toBe(false);
    expect(resolveOutreachErrorCopy('RATE_LIMITED', null)).toBeNull();
  });

  it('formats the next contact window', () => {
    const copy = resolveOutreachErrorCopy('OUTSIDE_CONTACT_HOURS', { nextWindowAt: new Date(2026, 10, 30, 9, 0).toISOString() }, { now: NOW });
    expect(copy.detail).toBe('Próxima janela: seg 09:00');
    expect(formatMoment(new Date(2026, 10, 26, 9, 0), NOW)).toBe('amanhã 09:00');
    expect(formatMoment(new Date(2026, 10, 25, 14, 30), NOW)).toBe('hoje 14:30');
    expect(formatMoment(new Date(2027, 1, 23, 9, 0), NOW)).toBe('23/02/2027');
  });

  it('formats short waits as a countdown', () => {
    const copy = resolveOutreachErrorCopy('OUTREACH_PACING', { retryAt: new Date(NOW.getTime() + 80_000).toISOString() }, { now: NOW });
    expect(copy.detail).toBe('Disponível de novo em 1 min 20 s');
    expect(formatDuration(45_000)).toBe('45 s');
    expect(formatDuration(3 * 3600_000 + 10 * 60_000)).toBe('3 h 10 min');
  });

  it('uses until / resetAt / limit details', () => {
    expect(resolveOutreachErrorCopy('CONTACT_COOLDOWN', { until: new Date(2027, 1, 23, 12).toISOString() }, { now: NOW }).detail).toBe(
      'Pausa até 23/02/2027',
    );
    expect(
      resolveOutreachErrorCopy(
        'OUTREACH_DAILY_CAP_REACHED',
        { limit: 20, used: 20, resetAt: new Date(2026, 10, 26, 0, 0).toISOString() },
        { now: NOW },
      ).detail,
    ).toBe('20 de 20 usados hoje · renova amanhã 00:00');
    expect(resolveOutreachErrorCopy('NUMBER_TOO_NEW', { until: new Date(2026, 10, 27, 10, 15).toISOString() }, { now: NOW }).detail).toBe(
      'Primeiros contatos liberados: sex 10:15',
    );
  });

  it('teto diário da EMPRESA (todos os números): explica que trocar de número não libera e mostra usados e renovação', () => {
    const copy = resolveOutreachErrorCopy(
      'OUTREACH_TENANT_DAILY_CAP_REACHED',
      { limit: 80, used: 80, resetAt: new Date(2026, 10, 26, 0, 0).toISOString() },
      { now: NOW },
    );
    expect(copy).toMatchObject({
      code: 'OUTREACH_TENANT_DAILY_CAP_REACHED',
      title: 'Limite diário de primeiros contatos da empresa',
      detail: '80 de 80 usados hoje · renova amanhã 00:00',
      kind: 'policy',
      retryable: false,
    });
    expect(copy.description).toContain('somando todos os números');
    expect(copy.description).toContain('trocar de número não libera');
    // Não se confunde com o teto do número.
    expect(copy.title).not.toBe(resolveOutreachErrorCopy('OUTREACH_DAILY_CAP_REACHED', null).title);
    expect(isOutreachErrorCode('outreach_tenant_daily_cap_reached')).toBe(true);
    expect(resolveOutreachErrorCopy('OUTREACH_TENANT_DAILY_CAP_REACHED', null, { now: NOW }).detail).toBeNull();
    // Chega à tela pelo mesmo caminho dos outros bloqueios (lib/errors.js).
    const error = { status: 429, payload: { success: false, error: { code: 'OUTREACH_TENANT_DAILY_CAP_REACHED', message: 'x', details: { limit: 40, used: 40 } } } };
    expect(getFriendlyErrorMessage(error)).toContain('A empresa já fez todos os primeiros contatos de hoje');
    expect(getFriendlyErrorMessage(error)).toContain('40 de 40 usados hoje.');
  });

  it('uses the tenant follow-up interval (details.followUpHours), falling back to 72 h', () => {
    const retryAt = new Date(2026, 10, 26, 14, 0).toISOString();
    const copy = resolveOutreachErrorCopy('CONTACT_FOLLOW_UP_TOO_SOON', { retryAt, unanswered: 1, followUpHours: 96 }, { now: NOW });
    expect(copy.description).toContain('96 h depois');
    expect(copy.description).not.toContain('72 h');
    expect(copy.detail).toBe('Próximo envio permitido: amanhã 14:00');
    expect(resolveOutreachErrorCopy('CONTACT_FOLLOW_UP_TOO_SOON', { retryAt }, { now: NOW }).description).toContain('72 h depois');
  });

  it('uses the real new-number period when the API sends both dates', () => {
    const copy = resolveOutreachErrorCopy(
      'NUMBER_TOO_NEW',
      { firstConnectedAt: new Date(2026, 10, 25, 8, 0).toISOString(), until: new Date(2026, 10, 30, 8, 0).toISOString() },
      { now: NOW },
    );
    expect(copy.description).toContain('Nas primeiras 120 h');
    expect(resolveOutreachErrorCopy('NUMBER_TOO_NEW', {}, { now: NOW }).description).toContain('72 h');
  });

  it('explains number restrictions by reason', () => {
    const banned = resolveOutreachErrorCopy('NUMBER_RESTRICTED', { reason: 'BANNED' }, { now: NOW });
    expect(banned.title).toMatch(/banido/i);
    expect(banned.detail).toBe('Sem previsão de liberação');
    const timelock = resolveOutreachErrorCopy('NUMBER_RESTRICTED', { reason: 'REACHOUT_TIMELOCK', until: new Date(2026, 10, 25, 18).toISOString() }, { now: NOW });
    expect(timelock.description).toMatch(/Respostas a quem escreveu continuam liberadas/);
    expect(timelock.detail).toBe('Previsão de liberação: hoje 18:00');
    expect(describeRestrictionReason('POSSIBLE_BLOCK').id).toBe('possible-block');
    expect(describeRestrictionReason('LOCKED').id).toBe('locked');
    expect(describeRestrictionReason('TEMPORARILY_BANNED').id).toBe('temporary-ban');
    // Strings reais da API (services/outreach/policy.ts e instance-state.ts).
    expect(describeRestrictionReason('REACHOUT_RESTRICTED_463').id).toBe('timelock');
    expect(describeRestrictionReason('NEW_CHAT_CAP_SECOND_WARNING').id).toBe('new-chat-cap');
    expect(describeRestrictionReason('NEW_CHAT_CAPPED').id).toBe('new-chat-cap');
    expect(describeRestrictionReason('LOW_REPLY_RATE').id).toBe('low-reply-rate');
    expect(describeRestrictionReason('BROKER_STATE_UNKNOWN').id).toBe('state-unknown');
    expect(resolveOutreachErrorCopy('INSS_CONTACT_RESTRICTED', { reason: 'CONSENT_NOT_DIRECT' }).detail).toMatch(/diretamente à empresa/);
  });

  it('uses the real details of the API contract (closedReason, until null, optedOutAt, identity)', () => {
    // OUTSIDE_CONTACT_HOURS: { nextWindowAt, timeZone, closedReason } (services/outreach/policy.ts).
    expect(
      resolveOutreachErrorCopy(
        'OUTSIDE_CONTACT_HOURS',
        { nextWindowAt: new Date(2026, 10, 30, 9, 0).toISOString(), timeZone: 'America/Sao_Paulo', closedReason: 'SUNDAY' },
        { now: NOW },
      ).detail,
    ).toBe('Domingo não tem envio. Próxima janela: seg 09:00');
    expect(resolveOutreachErrorCopy('OUTSIDE_CONTACT_HOURS', { nextWindowAt: null, closedReason: 'OUTSIDE_HOURS' }, { now: NOW }).detail).toBeNull();

    // NUMBER_RESTRICTED com `until: null` = sem previsão (restrição sem fim informado), exceto estado não confirmado.
    expect(resolveOutreachErrorCopy('NUMBER_RESTRICTED', { reason: 'REACHOUT_TIMELOCK', until: null }, { now: NOW }).detail).toBe(
      'Sem previsão de liberação',
    );
    expect(resolveOutreachErrorCopy('NUMBER_RESTRICTED', { reason: 'LOCKED', until: null, hardStop: true }, { now: NOW }).detail).toBe(
      'Sem previsão de liberação',
    );
    const unknownState = resolveOutreachErrorCopy('NUMBER_RESTRICTED', { reason: 'BROKER_STATE_UNKNOWN', until: null }, { now: NOW });
    expect(unknownState.detail).toBeNull();
    expect(unknownState.description).toMatch(/alguns minutos/);
    expect(resolveOutreachErrorCopy('NUMBER_RESTRICTED', {}, { now: NOW }).detail).toBeNull();

    // CONTACT_SUPPRESSED de contato bloqueado no cadastro.
    expect(resolveOutreachErrorCopy('CONTACT_SUPPRESSED', { reason: 'CONTACT_BLOCKED' }).detail).toBe(
      'Motivo: contato marcado como bloqueado no cadastro',
    );

    // CONTACT_OPTED_OUT: envio bloqueado e recusas da reversão (POST /api/contacts/:id/consents).
    const optedOutAt = new Date(2026, 10, 20, 15).toISOString();
    expect(resolveOutreachErrorCopy('CONTACT_OPTED_OUT', { reason: 'OPT_OUT', optedOutAt }).detail).toBe('Pedido de saída em 20/11/2026');
    expect(resolveOutreachErrorCopy('CONTACT_OPTED_OUT', { reason: 'CONSENT_PREDATES_OPT_OUT', optedOutAt }).detail).toBe(
      'A nova autorização precisa ser posterior ao pedido de saída (20/11/2026)',
    );
    expect(
      resolveOutreachErrorCopy('CONTACT_OPTED_OUT', { reason: 'OPT_OUT_REVERSAL_NOT_ACKNOWLEDGED', optedOutAt }).detail,
    ).toMatch(/^Confirme que ele pediu para voltar/);

    // OUTREACH_IDENTITY_REQUIRED: { missing: ['companyName', 'cnpj', 'partnerBank'] } (services/outreach/settings.ts).
    expect(resolveOutreachErrorCopy('OUTREACH_IDENTITY_REQUIRED', { missing: ['cnpj', 'partnerBank'] }).detail).toBe(
      'Faltou: CNPJ, banco parceiro',
    );
  });

  it('never ends the detail line with a period (getFriendlyErrorMessage adds one)', () => {
    const error = Object.assign(new Error('INSS'), {
      status: 422,
      payload: { success: false, error: { code: 'INSS_CONTACT_RESTRICTED', details: { reason: 'MISSING_BENEFIT_GRANT_DATE' } } },
    });
    expect(getFriendlyErrorMessage(error)).toMatch(/cadastro do contato\.$/);
    expect(getFriendlyErrorMessage(error)).not.toMatch(/\.\.$/);
  });

  it('lists what is missing in the first message', () => {
    expect(describeMissingItems(['companyName', 'SAIR'])).toBe('Faltou: identificação da empresa, instrução SAIR');
    expect(describeMissingItems(['url'])).toBe('Tire: links');
    expect(
      resolveOutreachErrorCopy('FIRST_MESSAGE_NONCOMPLIANT', { missing: ['identity', 'optOut', 'links'] }).detail,
    ).toBe('Faltou: identificação da empresa, instrução SAIR · Tire: links');
  });

  it('reads code/details from lib/api errors and powers getFriendlyErrorMessage', () => {
    const error = Object.assign(new Error('Fora do horário'), {
      status: 409,
      payload: { success: false, error: { code: 'OUTSIDE_CONTACT_HOURS', message: 'Fora do horário', details: { nextWindowAt: null } } },
    });
    expect(extractApiErrorInfo(error)).toMatchObject({ code: 'OUTSIDE_CONTACT_HOURS', status: 409 });
    expect(getFriendlyErrorMessage(error)).toMatch(/horário comercial/);
    expect(getFriendlyErrorMessage(new Error('Outra coisa'))).toBe('Outra coisa');
  });

  it('MISSING_LEGAL_BASIS orienta o atendente quando o legítimo interesse do Margens está desligado', () => {
    const disabled = resolveOutreachErrorCopy('MISSING_LEGAL_BASIS', {
      reason: 'LEGITIMATE_INTEREST_DISABLED',
      legitimateInterestEnabled: false,
    });
    expect(disabled.title).toBe('Legítimo interesse desligado');
    expect(disabled.description).toMatch(/veio do Margens/);
    expect(disabled.description).toMatch(/administrador/);
    expect(disabled.description).toMatch(/Base legal da abordagem/);
    expect(disabled.description).toMatch(/registre o consentimento/);
    // Sem o motivo, o texto de sempre (registrar o consentimento).
    expect(resolveOutreachErrorCopy('MISSING_LEGAL_BASIS', { legitimateInterestEnabled: false }).title).toBe('Falta registrar o consentimento');
    expect(
      resolveOutreachErrorCopy('MISSING_LEGAL_BASIS', { reason: 'LEGITIMATE_INTEREST_FOR_ANOTHER_PHONE', legitimateInterestPhoneLast4: '0001' }).detail,
    ).toBe('O lead do Margens foi encaminhado com outro telefone (final 0001), não com o telefone atual do contato');
    expect(
      resolveOutreachErrorCopy('INSS_CONTACT_RESTRICTED', { reason: 'CONSENT_NOT_DIRECT', legalBasis: 'LEGITIMATE_INTEREST' }).detail,
    ).toMatch(/legítimo interesse não basta/);
  });
});

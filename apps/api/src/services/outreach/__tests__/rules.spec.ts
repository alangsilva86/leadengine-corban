import { describe, expect, it } from 'vitest';

import {
  brazilNationalHolidays,
  easterSunday,
  evaluateContactHours,
  localDayBounds,
  zonedTimeToUtc,
} from '../hours';
import { computeDailyLimit, computeQuotaLimit, computeRampLimit, evaluateHealth } from '../budget';
import { evaluateContactFrequency } from '../frequency';
import { checkFirstMessageContent, containsUrl, renderFirstMessageTemplate } from '../content';
import { matchOptOut, normalizeOptOutText } from '../opt-out';
import { fingerprintPhone, toCanonicalPhoneDigits } from '../phone-hash';
import {
  DEFAULT_FIRST_MESSAGE_TEMPLATE,
  DEFAULT_OUTREACH_LIMITS,
  mergeOutreachSettings,
  normalizeLimits,
  OutreachSettingsUpdateSchema,
  parseOutreachSettings,
} from '../settings';
import {
  computeStateTransition,
  EMPTY_INSTANCE_STATE,
  parseBrokerInstanceSignal,
  resolveFirstContactPause,
  resolveHardStop,
} from '../instance-state';
import { OutreachPolicyError } from '../errors';
import { summarizeOutboundContent } from '../summarize-content';

const SP = 'America/Sao_Paulo';
const HOUR = 3_600_000;
const DAY = 86_400_000;
const limits = DEFAULT_OUTREACH_LIMITS;

describe('horário de contato (checagem 5)', () => {
  it('calcula a Páscoa e os feriados móveis (Carnaval, Sexta-feira Santa, Corpus Christi)', () => {
    expect(easterSunday(2026)).toEqual({ month: 4, day: 5 });
    expect(easterSunday(2027)).toEqual({ month: 3, day: 28 });
    expect(easterSunday(2024)).toEqual({ month: 3, day: 31 });
    const holidays2026 = brazilNationalHolidays(2026);
    expect(holidays2026.get('2026-02-16')).toMatch(/Carnaval/);
    expect(holidays2026.get('2026-02-17')).toMatch(/Carnaval/);
    expect(holidays2026.get('2026-04-03')).toBe('Sexta-feira Santa');
    expect(holidays2026.get('2026-06-04')).toBe('Corpus Christi');
    expect(holidays2026.get('2026-11-20')).toMatch(/Consciência Negra/);
    expect(holidays2026.get('2026-09-07')).toMatch(/Independência/);
    expect(brazilNationalHolidays(2027).get('2027-03-26')).toBe('Sexta-feira Santa');
    expect(brazilNationalHolidays(2023).has('2023-11-20')).toBe(false);
  });

  it('abre seg–sex 09:00–18:00 e sáb 09:00–13:00 no fuso de São Paulo', () => {
    // terça 24/11/2026 11:00 BRT
    expect(evaluateContactHours({ now: new Date('2026-11-24T14:00:00Z'), timeZone: SP }).open).toBe(true);
    // terça 08:59 BRT → abre 09:00 do mesmo dia
    const early = evaluateContactHours({ now: new Date('2026-11-24T11:59:00Z'), timeZone: SP });
    expect(early).toMatchObject({ open: false, closedReason: 'OUTSIDE_HOURS' });
    expect(early.nextWindowAt?.toISOString()).toBe('2026-11-24T12:00:00.000Z');
    // terça 18:00 BRT (fim exclusivo) → quarta 09:00
    const late = evaluateContactHours({ now: new Date('2026-11-24T21:00:00Z'), timeZone: SP });
    expect(late.open).toBe(false);
    expect(late.nextWindowAt?.toISOString()).toBe('2026-11-25T12:00:00.000Z');
    // sábado 12:59 aberto, 13:00 fechado → segunda 09:00
    expect(evaluateContactHours({ now: new Date('2026-11-28T15:59:00Z'), timeZone: SP }).open).toBe(true);
    const saturdayAfter = evaluateContactHours({ now: new Date('2026-11-28T16:00:00Z'), timeZone: SP });
    expect(saturdayAfter.open).toBe(false);
    expect(saturdayAfter.nextWindowAt?.toISOString()).toBe('2026-11-30T12:00:00.000Z');
  });

  it('fecha aos domingos e feriados (incluindo pontos facultativos) e pula para a próxima janela', () => {
    const sunday = evaluateContactHours({ now: new Date('2026-11-22T14:00:00Z'), timeZone: SP });
    expect(sunday).toMatchObject({ open: false, closedReason: 'SUNDAY' });
    expect(sunday.nextWindowAt?.toISOString()).toBe('2026-11-23T12:00:00.000Z');
    // Consciência Negra (sexta 20/11/2026) → sábado 09:00
    const blackConsciousness = evaluateContactHours({ now: new Date('2026-11-20T14:00:00Z'), timeZone: SP });
    expect(blackConsciousness).toMatchObject({ open: false, closedReason: 'HOLIDAY' });
    expect(blackConsciousness.nextWindowAt?.toISOString()).toBe('2026-11-21T12:00:00.000Z');
    // Carnaval: segunda e terça fechadas → quarta de cinzas 09:00
    const carnival = evaluateContactHours({ now: new Date('2026-02-16T14:00:00Z'), timeZone: SP });
    expect(carnival.closedReason).toBe('HOLIDAY');
    expect(carnival.nextWindowAt?.toISOString()).toBe('2026-02-18T12:00:00.000Z');
    expect(evaluateContactHours({ now: new Date('2026-04-03T14:00:00Z'), timeZone: SP }).closedReason).toBe('HOLIDAY');
    expect(evaluateContactHours({ now: new Date('2026-06-04T14:00:00Z'), timeZone: SP }).closedReason).toBe('HOLIDAY');
  });

  it('respeita datas extras do tenant e janelas mais restritas', () => {
    const extra = evaluateContactHours({
      now: new Date('2026-11-24T14:00:00Z'),
      timeZone: SP,
      extraClosedDates: ['2026-11-24'],
    });
    expect(extra).toMatchObject({ open: false, closedReason: 'EXTRA_CLOSED_DATE' });
    const noSaturday = evaluateContactHours({
      now: new Date('2026-11-28T13:00:00Z'),
      timeZone: SP,
      hours: { weekdays: ['10:00', '17:00'], saturday: null },
    });
    expect(noSaturday.closedReason).toBe('SATURDAY_CLOSED');
    expect(noSaturday.nextWindowAt?.toISOString()).toBe('2026-11-30T13:00:00.000Z');
  });

  it('usa o fuso do contato (Manaus UTC−4, Lisboa) e converte horários locais', () => {
    // 09:30 em SP = 08:30 em Manaus → fechado em Manaus
    const manaus = evaluateContactHours({ now: new Date('2026-11-24T12:30:00Z'), timeZone: 'America/Manaus' });
    expect(manaus.open).toBe(false);
    expect(manaus.nextWindowAt?.toISOString()).toBe('2026-11-24T13:00:00.000Z');
    expect(zonedTimeToUtc(2026, 7, 1, 9, 0, 'Europe/Lisbon').toISOString()).toBe('2026-07-01T08:00:00.000Z');
    expect(zonedTimeToUtc(2026, 1, 15, 9, 0, 'Europe/Lisbon').toISOString()).toBe('2026-01-15T09:00:00.000Z');
    const bounds = localDayBounds(new Date('2026-11-25T02:30:00Z'), SP); // 24/11 23:30 BRT
    expect(bounds.start.toISOString()).toBe('2026-11-24T03:00:00.000Z');
    expect(bounds.end.toISOString()).toBe('2026-11-25T03:00:00.000Z');
  });
});

describe('orçamento diário (checagem 10) e saúde (checagem 8)', () => {
  const first = new Date('2026-11-01T00:00:00Z');

  it('rampa 20 + 10 × semanas completas com teto 80 (tenant só reduz)', () => {
    expect(computeRampLimit(first, new Date(first.getTime() + 6 * DAY), limits)).toBe(20);
    expect(computeRampLimit(first, new Date(first.getTime() + 7 * DAY), limits)).toBe(30);
    expect(computeRampLimit(first, new Date(first.getTime() + 20 * DAY), limits)).toBe(40);
    expect(computeRampLimit(first, new Date(first.getTime() + 300 * DAY), limits)).toBe(80);
    const stricter = normalizeLimits({ dailyCap: 50, rampStart: 500, rampStepPerWeek: -3 });
    expect(stricter).toMatchObject({ dailyCap: 50, rampStart: 20, rampStepPerWeek: 0 });
    expect(normalizeLimits({ dailyCap: 1000 }).dailyCap).toBe(80);
    // Teto do tenant (soma de todos os números): padrão 80; como os demais limites, só pode ficar mais restritivo.
    expect(normalizeLimits({}).tenantDailyCap).toBe(80);
    expect(normalizeLimits({ tenantDailyCap: 1000 }).tenantDailyCap).toBe(80);
    expect(normalizeLimits({ tenantDailyCap: 40.4 }).tenantDailyCap).toBe(40);
    expect(normalizeLimits({ tenantDailyCap: 0 }).tenantDailyCap).toBe(1);
    expect(normalizeLimits({ pacingSeconds: 10 }).pacingSeconds).toBe(90);
    expect(normalizeLimits({ pacingSeconds: 300 }).pacingSeconds).toBe(300);
    expect(normalizeLimits({ quotaUsageShare: 0.95 }).quotaUsageShare).toBe(0.8);
    expect(normalizeLimits({ cooldownDays: 30, followUpHours: 120 })).toMatchObject({ cooldownDays: 90, followUpHours: 120 });
  });

  it('limita a 80% da cota restante dividida pelos dias do ciclo', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    expect(computeQuotaLimit({ total: 100, used: 40, cycleEndsAt: new Date(now.getTime() + 3 * DAY) }, now, limits)).toBe(16);
    expect(computeQuotaLimit({ total: 100, used: 100, cycleEndsAt: null }, now, limits)).toBe(0);
    const result = computeDailyLimit({
      now: new Date(first.getTime() + 300 * DAY),
      firstConnectedAt: first,
      limits,
      quota: { total: 100, used: 40, cycleEndsAt: new Date(first.getTime() + 303 * DAY) },
      capStatus: null,
      replyRate: null,
      restrictionClearedAt: null,
      budgetOverride: null,
    });
    expect(result).toMatchObject({ limit: 16, base: 80, factors: ['QUOTA'] });
  });

  it('reduz pela metade com FIRST_WARNING, taxa de resposta < 10% e nos 7 dias após uma restrição (acumulando)', () => {
    const now = new Date(first.getTime() + 300 * DAY);
    const base = { now, firstConnectedAt: first, limits, quota: null, restrictionClearedAt: null, budgetOverride: null };
    expect(computeDailyLimit({ ...base, capStatus: 'FIRST_WARNING', replyRate: null }).limit).toBe(40);
    expect(computeDailyLimit({ ...base, capStatus: null, replyRate: 0.09 }).limit).toBe(40);
    expect(computeDailyLimit({ ...base, capStatus: null, replyRate: 0.1 }).limit).toBe(80);
    expect(
      computeDailyLimit({ ...base, capStatus: null, replyRate: null, restrictionClearedAt: new Date(now.getTime() - 6 * DAY) }).limit
    ).toBe(40);
    expect(
      computeDailyLimit({ ...base, capStatus: null, replyRate: null, restrictionClearedAt: new Date(now.getTime() - 8 * DAY) }).limit
    ).toBe(80);
    const all = computeDailyLimit({
      ...base,
      capStatus: 'FIRST_WARNING',
      replyRate: 0.07,
      restrictionClearedAt: new Date(now.getTime() - DAY),
      budgetOverride: 100,
    });
    expect(all).toMatchObject({ limit: 10, factors: ['CAP_FIRST_WARNING', 'LOW_REPLY_RATE', 'POST_RESTRICTION'] });
    expect(computeDailyLimit({ ...base, capStatus: null, replyRate: null, budgetOverride: 5 })).toMatchObject({
      limit: 5,
      factors: ['OVERRIDE'],
    });
  });

  it('avalia saúde só com amostra ≥ 20: pausa 7 dias com resposta < 5% e 24 h com > 5% sem entrega', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    expect(evaluateHealth({ now, replies: { sent: 19, replied: 0 }, delivery: { sample: 19, undelivered: 19 }, limits })).toEqual({
      replyRate: null,
      possibleBlockRate: null,
      pause: null,
    });
    const lowReply = evaluateHealth({ now, replies: { sent: 40, replied: 1 }, delivery: { sample: 0, undelivered: 0 }, limits });
    expect(lowReply.pause).toEqual({ reason: 'LOW_REPLY_RATE', until: new Date(now.getTime() + 7 * DAY) });
    const halveOnly = evaluateHealth({ now, replies: { sent: 40, replied: 3 }, delivery: { sample: 0, undelivered: 0 }, limits });
    expect(halveOnly).toMatchObject({ replyRate: 0.075, pause: null });
    const blocks = evaluateHealth({ now, replies: { sent: 40, replied: 10 }, delivery: { sample: 50, undelivered: 3 }, limits });
    expect(blocks.pause).toEqual({ reason: 'POSSIBLE_BLOCK', until: new Date(now.getTime() + 24 * HOUR) });
    expect(
      evaluateHealth({ now, replies: { sent: 40, replied: 10 }, delivery: { sample: 50, undelivered: 2 }, limits }).pause
    ).toBeNull();
  });
});

describe('frequência por contato (checagem 6)', () => {
  const now = new Date('2026-11-24T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it('libera sem envios pendentes e exige 72 h até o único lembrete', () => {
    expect(evaluateContactFrequency({ now, unansweredSends: [], limits })).toEqual({ ok: true, unansweredInCycle: 0 });
    const tooSoon = evaluateContactFrequency({ now, unansweredSends: [ago(71 * HOUR)], limits });
    expect(tooSoon).toMatchObject({ ok: false, code: 'CONTACT_FOLLOW_UP_TOO_SOON', retryAt: new Date(now.getTime() + HOUR) });
    expect(evaluateContactFrequency({ now, unansweredSends: [ago(72 * HOUR)], limits }).ok).toBe(true);
  });

  it('pausa 90 dias após 2 sem resposta e reinicia o ciclo depois', () => {
    const cooldown = evaluateContactFrequency({ now, unansweredSends: [ago(10 * DAY), ago(5 * DAY)], limits });
    expect(cooldown).toMatchObject({ ok: false, code: 'CONTACT_COOLDOWN', until: new Date(now.getTime() + 85 * DAY) });
    expect(evaluateContactFrequency({ now, unansweredSends: [ago(100 * DAY), ago(90 * DAY)], limits }).ok).toBe(true);
    // ciclo novo: o envio de 1 dia atrás veio 92 dias depois do anterior → é o 1º do ciclo, só 72 h
    const newCycle = evaluateContactFrequency({ now, unansweredSends: [ago(95 * DAY), ago(93 * DAY), ago(DAY)], limits });
    expect(newCycle).toMatchObject({ ok: false, code: 'CONTACT_FOLLOW_UP_TOO_SOON', unansweredInCycle: 1 });
  });
});

describe('conteúdo da primeira mensagem (checagem 12)', () => {
  it('exige empresa e SAIR e proíbe links e anexos', () => {
    const ok = checkFirstMessageContent({
      content: { text: 'Olá, aqui é a Crédito Fácil. Se não quiser mais mensagens, responda SAIR.', hasMedia: false },
      companyName: 'Credito Facil',
    });
    expect(ok).toEqual({ compliant: true, missing: [] });
    const bad = checkFirstMessageContent({
      content: { text: 'Veja https://exemplo.com/oferta e saiba mais', hasMedia: true },
      companyName: 'Crédito Fácil',
    });
    expect(bad.missing).toEqual(['COMPANY_NAME', 'SAIR_INSTRUCTION', 'NO_URL', 'NO_MEDIA']);
    expect(checkFirstMessageContent({ content: { text: 'ACME — para parar, responda saindo', hasMedia: false }, companyName: 'ACME' }).missing).toEqual([
      'SAIR_INSTRUCTION',
    ]);
  });

  it('detecta URLs sem confundir CNPJ, valores ou abreviações', () => {
    expect(containsUrl('acesse www.banco.com')).toBe(true);
    expect(containsUrl('wa.me/5511999999999')).toBe(true);
    expect(containsUrl('bit.ly/abc')).toBe(true);
    expect(containsUrl('site exemplo.com.br.')).toBe(true);
    expect(containsUrl('CNPJ 12.345.678/0001-90, parcela de R$ 1.234,56')).toBe(false);
    expect(containsUrl('Sr. João, tudo bem? Fim.')).toBe(false);
  });

  it('preenche o modelo padrão e marca variáveis sem valor', () => {
    const rendered = renderFirstMessageTemplate(DEFAULT_FIRST_MESSAGE_TEMPLATE, {
      nome: 'Maria',
      agente: 'Ana',
      empresa: 'ACME',
      cnpj: '00.000.000/0001-00',
      banco: 'Banco X',
      origem: 'formulário do site',
    });
    expect(rendered.text).toMatch(/^Olá Maria, aqui é Ana, da ACME \(CNPJ 00\.000\.000\/0001-00\), correspondente bancário do Banco X\./);
    expect(rendered.text).toContain('[motivo]');
    expect(rendered.unresolved).toEqual(['motivo']);
    expect(renderFirstMessageTemplate('Olá{{nome}}!', {}).text).toBe('Olá!');
  });

  it('resume mídia/anexos como não-texto', () => {
    expect(summarizeOutboundContent({ type: 'TEXT', content: 'oi' })).toEqual({ text: 'oi', hasMedia: false });
    expect(summarizeOutboundContent({ type: 'image', content: null, caption: 'foto' }).hasMedia).toBe(true);
    expect(summarizeOutboundContent({ type: 'TEXT', content: 'oi', metadata: { location: { latitude: 1 } } }).hasMedia).toBe(true);
    expect(summarizeOutboundContent({ type: 'TEXT', content: 'oi', mediaUrl: 'https://x/y.png' }).hasMedia).toBe(true);
  });
});

describe('detector de opt-out', () => {
  it.each([
    'SAIR',
    'sair',
    'Sair!!',
    '  PARE  ',
    'parar',
    'Cancelar',
    'STOP',
    'descadastrar',
    'remover',
    'bloquear',
    'pare por favor',
    'sair da lista agora',
    'Não quero',
    'não quero mais receber isso, obrigado',
    'Por favor não me mande mais nada',
    'nao mande mais mensagens',
    'para de mandar mensagem',
    'Pare de mandar isso todo dia!!!',
    'me tira da lista',
    'me tire da lista por gentileza',
    'me remova',
    'Não tenho interesse.',
    'NÃO ME PERTURBE',
    'Para',
    'PARA!',
    'pare de me mandar mensagem',
    'por favor, pare',
    'me tira dessa lista',
    'me tire dessa lista, obrigado',
    'Não tenho mais interesse',
  ])('casa: %s', (text) => {
    expect(matchOptOut(text).matched).toBe(true);
  });

  it.each([
    'quero sair do aluguel',
    'como faço para sair do vermelho',
    'pode parar de cobrar juros alto que eu fecho',
    'parar de fumar é difícil demais',
    'sairei mais cedo hoje',
    'Olá, quero saber do consignado',
    'cancelamento do contrato anterior',
    'removeram meu cartão',
    'para quando é o pagamento?',
    'para mim está ótimo',
    'por favor parem de cobrar juros',
    '',
    '!!!',
  ])('não casa: %s', (text) => {
    expect(matchOptOut(text).matched).toBe(false);
  });

  it('normaliza acentos, pontuação e espaços', () => {
    expect(normalizeOptOutText('  NÃO,   me   PERTURBE!! ')).toBe('nao me perturbe');
    expect(matchOptOut('pare por favor')).toEqual({ matched: true, keyword: 'pare', rule: 'prefix' });
    expect(matchOptOut('eu não quero')).toEqual({ matched: true, keyword: 'nao quero', rule: 'phrase' });
    expect(matchOptOut('Para.')).toEqual({ matched: true, keyword: 'para', rule: 'exact' });
    expect(matchOptOut('ok, por favor pare agora')).toEqual({ matched: true, keyword: 'por favor pare', rule: 'phrase' });
  });
});

describe('hash de telefone da supressão', () => {
  it('canoniza formatos brasileiros para os mesmos dígitos E.164 (inclui o nono dígito)', () => {
    const canonical = '5511988887777';
    for (const raw of ['+55 11 98888-7777', '5511988887777', '(11) 98888-7777', '11988887777', '0055 11 98888 7777', '+551188887777', '551188887777']) {
      expect(toCanonicalPhoneDigits(raw)).toBe(canonical);
    }
    expect(toCanonicalPhoneDigits('+55 11 3333-4444')).toBe('551133334444');
    expect(toCanonicalPhoneDigits('(55) 99999-8888')).toBe('5555999998888');
    expect(toCanonicalPhoneDigits('+1 415 555 0100')).toBe('14155550100');
    expect(toCanonicalPhoneDigits('123')).toBeNull();
    const fingerprint = fingerprintPhone('+55 11 98888-7777');
    expect(fingerprint?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint?.last4).toBe('7777');
    expect(fingerprintPhone('11988887777')?.hash).toBe(fingerprint?.hash);
  });

  it('descarta o 0 de tronco e nunca prefixa 55 em número com DDI informado', () => {
    expect(toCanonicalPhoneDigits('011 98888-7777')).toBe('5511988887777');
    expect(toCanonicalPhoneDigits('(011) 3333-4444')).toBe('551133334444');
    expect(toCanonicalPhoneDigits('0 11 8888-7777')).toBe('5511988887777');
    // Com "+", 10–11 dígitos são de outro país (EUA, Reino Unido…), não um número brasileiro sem DDI.
    expect(toCanonicalPhoneDigits('+1 212 555 0100')).toBe('12125550100');
    expect(toCanonicalPhoneDigits('+44 20 7946 0958')).toBe('442079460958');
    // DDD 55 (RS) sem DDI continua nacional.
    expect(toCanonicalPhoneDigits('(55) 3222-1111')).toBe('555532221111');
    expect(toCanonicalPhoneDigits(null)).toBeNull();
    expect(toCanonicalPhoneDigits('+1234567890123456')).toBeNull();
  });

  it('descarta o código de operadora (0 + CSP + DDD + número) sem confundir com o 0 de tronco', () => {
    const mobile = '5511912345678';
    for (const raw of ['0 21 11 91234-5678', '0xx21 11 91234-5678', '015 11 91234-5678', '(0 41) (11) 91234 5678', '02111912345678']) {
      expect(toCanonicalPhoneDigits(raw)).toBe(mobile);
    }
    expect(fingerprintPhone('0 21 11 91234-5678')?.hash).toBe(fingerprintPhone('+55 11 91234-5678')?.hash);
    // Fixo (8 dígitos) e celular antigo de 8 dígitos (ganha o nono dígito, como nos outros formatos).
    expect(toCanonicalPhoneDigits('015 11 3333-4444')).toBe('551133334444');
    expect(toCanonicalPhoneDigits('0 21 11 8888-7777')).toBe('5511988887777');
    // O 0 de tronco sem operadora (11–12 dígitos) e o "0xx" sem CSP continuam como antes.
    expect(toCanonicalPhoneDigits('0 11 91234-5678')).toBe(mobile);
    expect(toCanonicalPhoneDigits('0xx11 91234-5678')).toBe(mobile);
    expect(toCanonicalPhoneDigits('011 3333-4444')).toBe('551133334444');
    // "00" segue sendo prefixo internacional (um CSP nunca começa com 0).
    expect(toCanonicalPhoneDigits('0055 11 91234-5678')).toBe(mobile);
    // Com "+" o número nunca é lido como discagem nacional (o DDI informado é mantido).
    expect(toCanonicalPhoneDigits('+44 020 7946 09581')).toBe('44020794609581');
  });

  it('CSP 55 coincide com a leitura "0 + DDI 55": as duas dão o mesmo número', () => {
    expect(toCanonicalPhoneDigits('0 55 11 91234-5678')).toBe('5511912345678');
    expect(toCanonicalPhoneDigits('0 55 11 3333-4444')).toBe('551133334444');
  });

  it('na dúvida não normaliza: 13–14 dígitos com um 0 inicial que não fecham como 0 + CSP + DDD + número viram null', () => {
    // DDD com 0 (não existe DDD com 0).
    expect(toCanonicalPhoneDigits('0 21 01 91234-5678')).toBeNull();
    expect(toCanonicalPhoneDigits('0 21 10 91234-5678')).toBeNull();
    // Assinante de 9 dígitos que não é celular (não começa com 9).
    expect(toCanonicalPhoneDigits('0 21 11 81234-5678')).toBeNull();
    // Assinante de 8 dígitos começando com 0 ou 1 (não existe).
    expect(toCanonicalPhoneDigits('0 21 11 1234-5678')).toBeNull();
    expect(toCanonicalPhoneDigits('0 21 11 0234-5678')).toBeNull();
    // Antes virava um número "estrangeiro" de 12–13 dígitos (hash de outra pessoa); agora não gera hash.
    expect(fingerprintPhone('0 351 912 345 678')).toBeNull();
  });
});

describe('configurações do tenant', () => {
  it('padrão desligado; fuso cai para settings.timezone; janelas só encolhem', () => {
    const empty = parseOutreachSettings({});
    expect(empty.enabled).toBe(false);
    expect(empty.timezone).toBe('America/Sao_Paulo');
    expect(parseOutreachSettings({ timezone: 'America/Manaus' }).timezone).toBe('America/Manaus');
    const parsed = parseOutreachSettings({
      outreach: { enabled: true, timezone: 'Invalid/Zone', contactHours: { weekdays: ['07:00', '20:00'], saturday: ['10:00', '12:00'] } },
    });
    expect(parsed.timezone).toBe('America/Sao_Paulo');
    expect(parsed.contactHours).toEqual({ weekdays: ['09:00', '18:00'], saturday: ['10:00', '12:00'] });
    expect(parseOutreachSettings({ outreach: { contactHours: { saturday: null } } }).contactHours.saturday).toBeNull();
  });

  it('exige identidade completa para ativar (OUTREACH_IDENTITY_REQUIRED)', () => {
    expect(() => mergeOutreachSettings({}, { enabled: true, identity: { companyName: 'ACME' } })).toThrow(OutreachPolicyError);
    try {
      mergeOutreachSettings({}, { enabled: true, identity: { companyName: 'ACME' } });
    } catch (error) {
      expect(error).toMatchObject({ code: 'OUTREACH_IDENTITY_REQUIRED', status: 400, details: { missing: ['cnpj', 'partnerBank'] } });
    }
    const { stored, effective } = mergeOutreachSettings(
      { outreach: { limits: { dailyCap: 40 } }, other: true },
      { enabled: true, identity: { companyName: 'ACME', cnpj: '00.000.000/0001-00', partnerBank: 'Banco X' }, limits: { pacingSeconds: 30 } }
    );
    expect(effective.enabled).toBe(true);
    expect(effective.limits).toMatchObject({ dailyCap: 40, pacingSeconds: 90 });
    expect(stored.limits).toEqual({ dailyCap: 40 });
  });
});

describe('configurações do tenant: base legal (legítimo interesse dos leads do Margens)', () => {
  const at = new Date('2026-11-24T15:00:00.000Z');
  const later = new Date('2026-11-25T10:00:00.000Z');
  const REFERENCE = 'Parecer jurídico 2026/11 — abordagem de leads do Margens';

  it('padrão desligado; enabled:true gravado sem referência não vale', () => {
    expect(parseOutreachSettings({}).legalBasis.legitimateInterest).toEqual({
      enabled: false,
      reference: null,
      enabledAt: null,
      enabledById: null,
      disabledAt: null,
      disabledById: null,
    });
    expect(parseOutreachSettings({ outreach: { legalBasis: { legitimateInterest: { enabled: true } } } }).legalBasis.legitimateInterest.enabled).toBe(false);
    expect(parseOutreachSettings({ outreach: { legalBasis: { legitimateInterest: { enabled: true, reference: '   ' } } } }).legalBasis.legitimateInterest.enabled).toBe(false);
  });

  it('ligar exige a referência do parecer (VALIDATION_ERROR com o campo); até 300 caracteres; quem/quando não vêm do corpo', () => {
    for (const update of [{ enabled: true }, { enabled: true, reference: '   ' }, { enabled: true, reference: null }]) {
      expect(() => mergeOutreachSettings({}, { legalBasis: { legitimateInterest: update } }, { userId: 'admin-1', now: at })).toThrow(
        expect.objectContaining({
          code: 'VALIDATION_ERROR',
          details: expect.objectContaining({
            reason: 'LEGAL_OPINION_REFERENCE_REQUIRED',
            errors: [expect.objectContaining({ field: 'legalBasis.legitimateInterest.reference' })],
          }),
        })
      );
    }
    expect(OutreachSettingsUpdateSchema.safeParse({ legalBasis: { legitimateInterest: { enabled: true, reference: 'x'.repeat(301) } } }).success).toBe(false);
    expect(OutreachSettingsUpdateSchema.safeParse({ legalBasis: { legitimateInterest: { enabled: true, reference: 'x'.repeat(300) } } }).success).toBe(true);
    expect(
      OutreachSettingsUpdateSchema.safeParse({ legalBasis: { legitimateInterest: { enabled: true, reference: REFERENCE, enabledById: 'outro' } } }).success
    ).toBe(false);
  });

  it('ligar, salvar de novo, trocar a referência e desligar: grava quem e quando e diz o que mudou', () => {
    const enabled = mergeOutreachSettings(
      { outreach: { enabled: false }, other: true },
      { legalBasis: { legitimateInterest: { enabled: true, reference: `  ${REFERENCE}  ` } } },
      { userId: 'admin-1', now: at }
    );
    expect(enabled.effective.legalBasis.legitimateInterest).toEqual({
      enabled: true,
      reference: REFERENCE,
      enabledAt: at.toISOString(),
      enabledById: 'admin-1',
      disabledAt: null,
      disabledById: null,
    });
    expect(enabled.stored.legalBasis).toEqual({ legitimateInterest: enabled.effective.legalBasis.legitimateInterest });
    expect(enabled.legalBasisChanges).toEqual([
      { code: 'LEGITIMATE_INTEREST_ENABLED', reference: REFERENCE, previousReference: null, changedById: 'admin-1', changedAt: at.toISOString() },
    ]);
    // A outra parte das configurações não muda o legítimo interesse (e o outreach continua desligado).
    expect(enabled.effective.enabled).toBe(false);

    const tenantSettings = { outreach: enabled.stored };
    const same = mergeOutreachSettings(tenantSettings, { legalBasis: { legitimateInterest: { enabled: true, reference: REFERENCE } } }, { userId: 'admin-2', now: later });
    expect(same.legalBasisChanges).toEqual([]);
    expect(same.effective.legalBasis.legitimateInterest).toMatchObject({ enabledAt: at.toISOString(), enabledById: 'admin-1' });
    expect(mergeOutreachSettings(tenantSettings, { limits: { dailyCap: 40 } }, { userId: 'admin-2', now: later }).legalBasisChanges).toEqual([]);

    const renamed = mergeOutreachSettings(tenantSettings, { legalBasis: { legitimateInterest: { reference: 'Parecer 2026/12' } } }, { userId: 'admin-2', now: later });
    expect(renamed.legalBasisChanges).toEqual([
      { code: 'LEGITIMATE_INTEREST_REFERENCE_CHANGED', reference: 'Parecer 2026/12', previousReference: REFERENCE, changedById: 'admin-2', changedAt: later.toISOString() },
    ]);
    expect(renamed.effective.legalBasis.legitimateInterest).toMatchObject({ enabled: true, enabledById: 'admin-1' });
    // Ligado, a referência não pode ser apagada.
    expect(() => mergeOutreachSettings(tenantSettings, { legalBasis: { legitimateInterest: { reference: null } } }, { userId: 'admin-2', now: later })).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' })
    );

    const disabled = mergeOutreachSettings(tenantSettings, { legalBasis: { legitimateInterest: { enabled: false } } }, { userId: 'admin-2', now: later });
    expect(disabled.effective.legalBasis.legitimateInterest).toEqual({
      enabled: false,
      reference: REFERENCE,
      enabledAt: at.toISOString(),
      enabledById: 'admin-1',
      disabledAt: later.toISOString(),
      disabledById: 'admin-2',
    });
    expect(disabled.legalBasisChanges).toEqual([
      expect.objectContaining({ code: 'LEGITIMATE_INTEREST_DISABLED', changedById: 'admin-2', changedAt: later.toISOString() }),
    ]);
  });
});

describe('estado do número (metadata.outreach)', () => {
  const now = new Date('2026-11-24T12:00:00Z');

  it('lê os campos planos do broker em qualquer envelope', () => {
    expect(parseBrokerInstanceSignal({ instance: { id: 'x', status: 'connected', connected: true } })).toEqual({
      status: 'connected',
      connected: true,
    });
    expect(parseBrokerInstanceSignal({ payload: { restrictionActive: true, newChatCapStatus: 'capped' } })).toEqual({
      restrictionActive: true,
      newChatCapStatus: 'CAPPED',
    });
    expect(parseBrokerInstanceSignal({ foo: 1 })).toBeNull();
  });

  it('registra e limpa bloqueios totais (402/403/406)', () => {
    const banned = computeStateTransition({
      prev: EMPTY_INSTANCE_STATE,
      signal: { lastError: 'TEMPORARILY_BANNED', banEndsAt: '2026-11-25T12:00:00.000Z', banReasonCode: 101, connected: false },
      now,
      limits,
      source: 'webhook',
    });
    expect(banned.next.hardStop).toEqual({ reason: 'TEMPORARILY_BANNED', until: '2026-11-25T12:00:00.000Z' });
    expect(banned.events).toEqual([
      expect.objectContaining({ type: 'RESTRICTION_DETECTED', code: 'TEMPORARILY_BANNED' }),
    ]);
    expect(resolveHardStop(banned.next, now)).toEqual({ reason: 'TEMPORARILY_BANNED', until: new Date('2026-11-25T12:00:00.000Z') });
    expect(resolveHardStop(banned.next, new Date('2026-11-25T12:00:01Z'))).toBeNull();
    const same = computeStateTransition({ prev: banned.next, signal: { lastError: 'TEMPORARILY_BANNED', banEndsAt: '2026-11-25T12:00:00.000Z' }, now, limits, source: 'webhook' });
    expect(same.events).toEqual([]);
    const cleared = computeStateTransition({ prev: banned.next, signal: { lastError: null, connected: true }, now, limits, source: 'webhook' });
    expect(cleared.next.hardStop).toBeNull();
    expect(cleared.events).toEqual([expect.objectContaining({ type: 'RESTRICTION_CLEARED', code: 'TEMPORARILY_BANNED' })]);
    const locked = computeStateTransition({ prev: EMPTY_INSTANCE_STATE, signal: { lastError: 'BANNED' }, now, limits, source: 'webhook' });
    expect(resolveHardStop(locked.next, new Date('2030-01-01T00:00:00Z'))).toEqual({ reason: 'BANNED', until: null });
  });

  it('pausa primeiros contatos durante o timelock até o fim + 24 h e mais 24 h após a liberação', () => {
    const active = computeStateTransition({
      prev: EMPTY_INSTANCE_STATE,
      signal: { restrictionActive: true, restrictionEndsAt: '2026-11-25T00:00:00.000Z', restrictionType: 'REACHOUT_TIMELOCK' },
      now,
      limits,
      source: 'webhook',
    });
    expect(active.next.pausedUntil).toBe('2026-11-26T00:00:00.000Z');
    expect(active.events[0]).toMatchObject({ type: 'RESTRICTION_DETECTED', code: 'REACHOUT_TIMELOCK' });
    expect(resolveFirstContactPause({ state: active.next, now, limits })).toEqual({
      until: new Date('2026-11-26T00:00:00.000Z'),
      reason: 'REACHOUT_TIMELOCK',
    });
    const noEnd = computeStateTransition({ prev: EMPTY_INSTANCE_STATE, signal: { restrictionActive: true }, now, limits, source: 'webhook' });
    expect(resolveFirstContactPause({ state: noEnd.next, now, limits })).toEqual({ until: null, reason: 'REACHOUT_TIMELOCK' });
    const laterNow = new Date('2026-11-24T18:00:00Z');
    const cleared = computeStateTransition({ prev: noEnd.next, signal: { restrictionActive: false }, now: laterNow, limits, source: 'webhook' });
    expect(cleared.next.pausedUntil).toBe('2026-11-25T18:00:00.000Z');
    expect(cleared.next.restrictionClearedAt).toBe(laterNow.toISOString());
    expect(cleared.events[0]).toMatchObject({ type: 'RESTRICTION_CLEARED' });
    expect(resolveFirstContactPause({ state: cleared.next, now: laterNow, limits })?.reason).toBe('RESTRICTION_COOLDOWN');
  });

  it('cota: FIRST_WARNING só avisa; SECOND_WARNING/CAPPED pausam até o fim do ciclo', () => {
    const warning = computeStateTransition({
      prev: EMPTY_INSTANCE_STATE,
      signal: { newChatCapStatus: 'FIRST_WARNING', newChatQuotaTotal: 100, newChatQuotaUsed: 60, newChatCycleEndsAt: '2026-11-30T00:00:00.000Z' },
      now,
      limits,
      source: 'webhook',
    });
    expect(warning.events[0]).toMatchObject({ type: 'CAP_WARNING', code: 'FIRST_WARNING' });
    expect(resolveFirstContactPause({ state: warning.next, now, limits })).toBeNull();
    const capped = computeStateTransition({ prev: warning.next, signal: { newChatCapStatus: 'CAPPED' }, now, limits, source: 'webhook' });
    expect(resolveFirstContactPause({ state: capped.next, now, limits })).toEqual({
      until: new Date('2026-11-30T00:00:00.000Z'),
      reason: 'NEW_CHAT_CAPPED',
    });
    expect(resolveFirstContactPause({ state: capped.next, now: new Date('2026-12-01T00:00:00Z'), limits })).toBeNull();
  });

  it('firstConnectedAt do broker sempre substitui o guardado: data nova (reset), null (logout/wipe) e data mais antiga', () => {
    const prev = { ...EMPTY_INSTANCE_STATE, firstConnectedAt: '2026-10-01T00:00:00.000Z', phoneNumber: '5511988887777' };
    // Reconexão depois de um reset: a data nova vale (a rampa e as 72 h recomeçam).
    const newer = computeStateTransition({ prev, signal: { firstConnectedAt: '2026-11-01T00:00:00.000Z' }, now, limits, source: 'webhook' });
    expect(newer.next.firstConnectedAt).toBe('2026-11-01T00:00:00.000Z');
    expect(newer.next.numberSince).toBeNull();
    // Reset (null): zera e marca desde quando o número atual está na instância.
    const reset = computeStateTransition({ prev, signal: { firstConnectedAt: null }, now, limits, source: 'webhook' });
    expect(reset.next.firstConnectedAt).toBeNull();
    expect(reset.next.numberSince).toBe(now.toISOString());
    expect(reset.next.stateUpdatedAt).toBe(now.toISOString());
    // null sem data anterior não inventa um reset.
    const nothing = computeStateTransition({ prev: EMPTY_INSTANCE_STATE, signal: { firstConnectedAt: null }, now, limits, source: 'webhook' });
    expect(nothing.next.numberSince).toBeNull();
    // Data mais antiga sem troca de número: aceita (decisão documentada — o broker só muda a data passando por null;
    // o "agora" carimbado pela API é só uma estimativa).
    const older = computeStateTransition({
      prev: { ...prev, firstConnectedAt: now.toISOString() },
      signal: { firstConnectedAt: '2026-09-01T00:00:00.000Z', phoneNumber: '5511988887777' },
      now,
      limits,
      source: 'broker_refresh',
    });
    expect(older.next.firstConnectedAt).toBe('2026-09-01T00:00:00.000Z');
    // Sinal sem o campo (broker antigo) não mexe na data.
    const absent = computeStateTransition({ prev, signal: { status: 'connected', connected: true }, now, limits, source: 'webhook' });
    expect(absent.next.firstConnectedAt).toBe('2026-10-01T00:00:00.000Z');
    expect(absent.next.stateUpdatedAt).toBeNull();
  });

  it('troca de número: recomeça a contagem agora (data informada anterior é suspeita), marca numberSince e zera a vez', () => {
    const prev = {
      ...EMPTY_INSTANCE_STATE,
      firstConnectedAt: '2026-01-01T00:00:00.000Z',
      phoneNumber: '5511988887777',
      lastFirstContactAt: '2026-11-24T11:59:00.000Z',
    };
    const changed = computeStateTransition({
      prev,
      signal: { phoneNumber: '+55 21 97777-6666', firstConnectedAt: '2026-01-01T00:00:00.000Z' },
      now,
      limits,
      source: 'broker_refresh',
    });
    expect(changed.next).toMatchObject({
      phoneNumber: '5521977776666',
      firstConnectedAt: now.toISOString(),
      numberSince: now.toISOString(),
      lastFirstContactAt: null,
    });
    // Só o número (sincronização da coluna phoneNumber): idem, sem marcar estado do broker como atualizado.
    const synced = computeStateTransition({ prev, signal: { phoneNumber: '5521977776666' }, now, limits, source: 'phone_number_sync' });
    expect(synced.next).toMatchObject({ firstConnectedAt: now.toISOString(), numberSince: now.toISOString() });
    expect(synced.next.stateUpdatedAt).toBeNull();
    // Data posterior a "agora" (relógio do broker adiantado) é mantida: é ainda mais conservadora.
    const future = computeStateTransition({
      prev,
      signal: { phoneNumber: '5521977776666', firstConnectedAt: '2026-11-24T12:05:00.000Z' },
      now,
      limits,
      source: 'broker_refresh',
    });
    expect(future.next.firstConnectedAt).toBe('2026-11-24T12:05:00.000Z');
    // Primeiro número visto (sem número anterior) ou o mesmo número: só registra, não recomeça.
    const first = computeStateTransition({ prev: { ...prev, phoneNumber: null }, signal: { phoneNumber: '5521977776666' }, now, limits, source: 'phone_number_sync' });
    expect(first.next).toMatchObject({ phoneNumber: '5521977776666', firstConnectedAt: '2026-01-01T00:00:00.000Z', numberSince: null });
    const same = computeStateTransition({ prev, signal: { phoneNumber: '+55 11 98888-7777' }, now, limits, source: 'phone_number_sync' });
    expect(same.next).toMatchObject({ firstConnectedAt: '2026-01-01T00:00:00.000Z', numberSince: null });
    // Broker sem número (durante o pareamento) não apaga o número guardado.
    const pairing = computeStateTransition({ prev, signal: { phoneNumber: null, firstConnectedAt: null }, now, limits, source: 'broker_refresh' });
    expect(pairing.next.phoneNumber).toBe('5511988887777');
  });

  it('conectar sem erro libera o bloqueio total, com ou sem lastError no sinal', () => {
    const prev = { ...EMPTY_INSTANCE_STATE, hardStop: { reason: 'LOCKED', until: null } };
    for (const signal of [{ connected: true }, { connected: true, lastError: null }]) {
      const cleared = computeStateTransition({ prev, signal, now, limits, source: 'webhook' });
      expect(cleared.next.hardStop).toBeNull();
      expect(cleared.next.restrictionClearedAt).toBe(now.toISOString());
      expect(cleared.events).toEqual([expect.objectContaining({ type: 'RESTRICTION_CLEARED', code: 'LOCKED' })]);
    }
    const stillDown = computeStateTransition({ prev, signal: { connected: false, lastError: null }, now, limits, source: 'webhook' });
    expect(stillDown.next.hardStop).toEqual({ reason: 'LOCKED', until: null });
  });

  it('lê phoneNumber e firstConnectedAt do broker (dígitos; ISO, epoch em s ou ms)', () => {
    expect(
      parseBrokerInstanceSignal({ instance: { phoneNumber: '+55 (11) 98888-7777', firstConnectedAt: 1_764_000_000 } })
    ).toEqual({ phoneNumber: '5511988887777', firstConnectedAt: new Date(1_764_000_000_000).toISOString() });
    expect(parseBrokerInstanceSignal({ phoneNumber: '123', firstConnectedAt: 'not a date' })).toEqual({ phoneNumber: null, firstConnectedAt: null });
  });
});

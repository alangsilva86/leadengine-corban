import { describe, expect, it } from 'vitest';

import {
  describeMetaWindow,
  formatWindowRemaining,
  isMetaTicket,
  resolveMetaChannel,
  resolveMetaContactHandle,
  resolveMetaSendError,
  resolveMetaViaLabel,
  resolveTicketChannel,
  toInboxWindowState,
} from '../metaChannel.js';

const NOW = new Date(2026, 10, 30, 9, 20, 0).getTime();
const at = (ms) => new Date(NOW + ms).toISOString();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const openWindow = (remainingMs, extra = {}) => ({
  channel: 'INSTAGRAM',
  state: 'OPEN',
  standardWindowHours: 24,
  lastInboundAt: at(-HOUR),
  closesAt: at(remainingMs),
  humanAgentUntil: null,
  canSend: true,
  reason: null,
  ...extra,
});

describe('identidade do canal', () => {
  const instagramTicket = {
    id: 't-ig',
    channel: 'INSTAGRAM',
    metadata: { meta: { channel: 'INSTAGRAM', assetId: 'asset-ig', username: 'maria.souza' } },
  };

  it('reconhece Messenger/Instagram pelo canal do ticket ou por metadata.meta', () => {
    expect(resolveMetaChannel(instagramTicket)).toBe('INSTAGRAM');
    expect(resolveMetaChannel({ channel: 'CHAT', metadata: { meta: { channel: 'messenger' } } })).toBe('MESSENGER');
    expect(isMetaTicket({ channel: 'WHATSAPP' })).toBe(false);
    expect(resolveTicketChannel({ channel: 'WHATSAPP' })).toBe('WHATSAPP');
    expect(resolveTicketChannel({}, { isWhatsApp: true })).toBe('WHATSAPP');
    expect(resolveTicketChannel({})).toBeNull();
  });

  it('monta "via @conta" (Instagram) e "via Página" (Messenger), com @ do cliente', () => {
    expect(resolveMetaContactHandle(instagramTicket)).toBe('@maria.souza');
    expect(resolveMetaViaLabel(instagramTicket, { id: 'asset-ig', username: 'corban.sp', name: 'Corban SP' })).toBe(
      '@corban.sp',
    );
    expect(resolveMetaViaLabel(instagramTicket, null)).toBe('Instagram');
    const messengerTicket = { channel: 'MESSENGER', metadata: { meta: { assetId: 'page-1' } } };
    expect(resolveMetaViaLabel(messengerTicket, { id: 'page-1', name: 'Corban Crédito' })).toBe('Corban Crédito');
    expect(resolveMetaContactHandle(messengerTicket)).toBeNull();
    expect(resolveMetaViaLabel({ channel: 'WHATSAPP' }, null)).toBeNull();
  });
});

describe('describeMetaWindow', () => {
  it('janela aberta com folga: verde, prazo e contagem "5h12"', () => {
    const described = describeMetaWindow(openWindow(5 * HOUR + 12 * MIN + 20 * 1000), { now: NOW });
    expect(described).toMatchObject({ state: 'open', tone: 'success', canSend: true, countdown: '5h12' });
    expect(described.label).toBe('Janela aberta · responda até 14:32');
    expect(described.srLabel).toBe('Janela de resposta aberta. Responda até 14:32.');
  });

  it('âmbar com menos de 2 h e vermelho com menos de 30 min', () => {
    expect(describeMetaWindow(openWindow(2 * HOUR + MIN), { now: NOW }).tone).toBe('success');
    expect(describeMetaWindow(openWindow(HOUR + 59 * MIN), { now: NOW })).toMatchObject({ tone: 'warning', countdown: '1h59' });
    expect(describeMetaWindow(openWindow(30 * MIN), { now: NOW }).tone).toBe('warning');
    expect(describeMetaWindow(openWindow(29 * MIN + 30 * 1000), { now: NOW })).toMatchObject({
      tone: 'danger',
      countdown: '29 min',
    });
  });

  it('janela de 7 dias (anúncio) mostra o dia do prazo', () => {
    const described = describeMetaWindow(openWindow(3 * 24 * HOUR + 4 * HOUR), { now: NOW });
    expect(described.label).toBe('Janela aberta · responda até 03/12 às 13:20');
    expect(described.countdown).toBe('3d 4h');
  });

  it('HUMAN_AGENT: só respostas manuais até a data', () => {
    const described = describeMetaWindow(
      { channel: 'MESSENGER', state: 'HUMAN_AGENT', closesAt: at(-HOUR), humanAgentUntil: new Date(2026, 11, 5, 9).toISOString(), canSend: true },
      { now: NOW },
    );
    expect(described).toMatchObject({ state: 'human_agent', tone: 'warning', canSend: true, label: 'Só respostas manuais até 05/12' });
  });

  it('CLOSED (ou canSend=false) bloqueia com a explicação do canal', () => {
    const closed = describeMetaWindow({ channel: 'INSTAGRAM', state: 'CLOSED', canSend: false }, { now: NOW });
    expect(closed).toMatchObject({ state: 'closed', tone: 'danger', canSend: false });
    expect(closed.description).toBe('Você só pode responder pelo Instagram quando o cliente escrever de novo.');
    expect(describeMetaWindow(openWindow(HOUR, { canSend: false }), { now: NOW }).state).toBe('closed');
  });

  it('a contagem local fecha a janela sem esperar a próxima consulta', () => {
    expect(describeMetaWindow(openWindow(-MIN), { now: NOW }).state).toBe('closed');
    expect(describeMetaWindow(openWindow(-MIN, { humanAgentUntil: at(2 * 24 * HOUR) }), { now: NOW }).state).toBe(
      'human_agent',
    );
  });

  it('sem dado ou estado desconhecido: null (não bloqueia)', () => {
    expect(describeMetaWindow(null, { now: NOW })).toBeNull();
    expect(describeMetaWindow({ state: 'WHATEVER' }, { now: NOW })).toBeNull();
  });

  it('converte para o formato de janela do Inbox', () => {
    expect(toInboxWindowState(describeMetaWindow(openWindow(5 * HOUR), { now: NOW }))).toMatchObject({ state: 'open', isOpen: true });
    expect(toInboxWindowState(describeMetaWindow(openWindow(20 * MIN), { now: NOW }))).toMatchObject({ state: 'closing' });
    expect(toInboxWindowState(describeMetaWindow({ state: 'CLOSED' }, { now: NOW }))).toMatchObject({ state: 'closed', isOpen: false });
  });

  it('formata o tempo restante', () => {
    expect(formatWindowRemaining(20 * 1000)).toBe('menos de 1 min');
    expect(formatWindowRemaining(42 * MIN)).toBe('42 min');
    expect(formatWindowRemaining(5 * HOUR + 5 * MIN)).toBe('5h05');
    expect(formatWindowRemaining(2 * 24 * HOUR)).toBe('2d');
  });
});

describe('resolveMetaSendError', () => {
  it('409 META_WINDOW_CLOSED usa a frase pronta da API', () => {
    const error = {
      status: 409,
      payload: { success: false, error: { code: 'META_WINDOW_CLOSED', message: 'A janela de 24 h fechou. Espere o cliente escrever.' } },
    };
    expect(resolveMetaSendError(error)).toMatchObject({
      code: 'META_WINDOW_CLOSED',
      kind: 'window',
      tone: 'policy',
      title: 'Janela de resposta fechada',
      description: 'A janela de 24 h fechou. Espere o cliente escrever.',
    });
  });

  it('502 META_SEND_FAILED mostra issue.title e issue.action (e o link de ajuda)', () => {
    const issue = { code: 'TOKEN_INVALID', title: 'A conexão com a Página expirou', action: 'Peça a um administrador para reconectar.', helpUrl: 'https://example.com/ajuda' };
    expect(
      resolveMetaSendError({ status: 502, payload: { error: { code: 'META_SEND_FAILED', message: 'x', details: { issue } } } }),
    ).toMatchObject({
      kind: 'send',
      tone: 'error',
      title: 'A conexão com a Página expirou',
      description: 'Peça a um administrador para reconectar.',
      actionLabel: 'Ver como resolver',
      actionHref: 'https://example.com/ajuda',
    });
    // `issue` direto no erro (resultado sem exceção).
    expect(resolveMetaSendError({ code: 'META_SEND_FAILED', issue: { title: 'Pessoa indisponível', action: 'Tente pelo WhatsApp.' } })).toMatchObject({
      title: 'Pessoa indisponível',
      description: 'Tente pelo WhatsApp.',
      actionHref: null,
    });
  });

  it('ignora outros códigos', () => {
    expect(resolveMetaSendError({ payload: { error: { code: 'BROKER_TIMEOUT' } } })).toBeNull();
    expect(resolveMetaSendError(null)).toBeNull();
  });
});

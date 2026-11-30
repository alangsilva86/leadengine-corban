import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { buildMetaEventKey, explodeMetaWebhookBody, normalizeMetaTimestamp, verifyMetaSignature } from '../events';

const base = { sender: { id: 'psid-1' }, recipient: { id: 'page-1' }, timestamp: 1764500000000 };

describe('explodeMetaWebhookBody', () => {
  it('explode messaging, standby e changes com campo, ativo, conversa e horário', () => {
    const events = explodeMetaWebhookBody({
      object: 'instagram',
      entry: [
        {
          id: 'ig-1',
          time: 1764500009000,
          messaging: [{ ...base, recipient: { id: 'ig-1' }, message: { mid: 'm1', text: 'oi' } }],
          standby: [{ ...base, message: { mid: 'm2' } }],
          changes: [{ field: 'leadgen', value: { leadgen_id: 'lg-1', created_time: 1764500003 } }],
        },
      ],
    });
    expect(events).toHaveLength(3);
    expect(events.map((event) => [event.object, event.field, event.assetId, event.payload.threadKey])).toEqual([
      ['instagram', 'messaging', 'ig-1', 'psid-1'],
      ['instagram', 'standby', 'ig-1', 'psid-1'],
      ['instagram', 'leadgen', 'ig-1', null],
    ]);
    expect(events[0]!.occurredAt.toISOString()).toBe(new Date(1764500000000).toISOString());
    // created_time do leadgen vem em segundos.
    expect(events[2]!.occurredAt.getTime()).toBe(1764500003000);
  });

  it('eco: a conversa é a do destinatário (cliente)', () => {
    const [event] = explodeMetaWebhookBody({
      object: 'page',
      entry: [{ id: 'page-1', messaging: [{ sender: { id: 'page-1' }, recipient: { id: 'psid-9' }, timestamp: 1, message: { mid: 'e1', is_echo: true } }] }],
    });
    expect(event!.payload.threadKey).toBe('psid-9');
  });

  it('eventKey determinístico: reenvio cai na mesma chave e repetição no lote sai uma vez', () => {
    const body = {
      object: 'page',
      entry: [
        { id: 'page-1', time: 1, messaging: [{ ...base, message: { mid: 'm1', text: 'oi' } }, { ...base, message: { mid: 'm1', text: 'oi' } }] },
      ],
    };
    const first = explodeMetaWebhookBody(body);
    const retry = explodeMetaWebhookBody(JSON.parse(JSON.stringify(body)));
    expect(first).toHaveLength(1);
    expect(retry[0]!.eventKey).toBe(first[0]!.eventKey);
    expect(first[0]!.eventKey).toBe(buildMetaEventKey('page', 'messaging', 'page-1', 'message:m1'));
  });

  it('chaves distintas para mensagem, apagada, reação, leitura, entrega, postback e leadgen', () => {
    const events = explodeMetaWebhookBody({
      object: 'page',
      entry: [
        {
          id: 'page-1',
          messaging: [
            { ...base, message: { mid: 'm1', text: 'oi' } },
            { ...base, message: { mid: 'm1', is_deleted: true } },
            { ...base, reaction: { mid: 'm1', action: 'react', emoji: '❤️' } },
            { ...base, reaction: { mid: 'm1', action: 'unreact' } },
            { ...base, read: { watermark: 100 } },
            { ...base, delivery: { mids: ['b', 'a'], watermark: 100 } },
            { ...base, postback: { mid: 'p1', title: 'Quero' } },
            { ...base, referral: { ref: 'promo', source: 'ADS', ad_id: 'ad-1' } },
          ],
          changes: [{ field: 'leadgen', value: { leadgen_id: 'lg-1' } }],
        },
      ],
    });
    expect(new Set(events.map((event) => event.eventKey)).size).toBe(9);
  });

  it('delivery: a ordem dos mids não muda a chave', () => {
    const make = (mids: string[]) =>
      explodeMetaWebhookBody({ object: 'page', entry: [{ id: 'page-1', messaging: [{ ...base, delivery: { mids, watermark: 5 } }] }] })[0]!.eventKey;
    expect(make(['a', 'b'])).toBe(make(['b', 'a']));
  });

  it('ignora objetos desconhecidos e entradas sem id', () => {
    expect(explodeMetaWebhookBody({ object: 'user', entry: [{ id: '1', messaging: [base] }] })).toEqual([]);
    expect(explodeMetaWebhookBody({ object: 'page', entry: [{ messaging: [base] }] })).toEqual([]);
    expect(explodeMetaWebhookBody(null)).toEqual([]);
  });
});

describe('verifyMetaSignature', () => {
  const raw = Buffer.from('{"a":"\\u00e9"}');
  const header = `sha256=${createHmac('sha256', 's3cret').update(raw).digest('hex')}`;

  it('aceita o HMAC dos bytes exatos e recusa o resto', () => {
    expect(verifyMetaSignature(raw, header, 's3cret')).toBe(true);
    expect(verifyMetaSignature(raw, header.toUpperCase().replace('SHA256=', 'sha256='), 's3cret')).toBe(true);
    expect(verifyMetaSignature(raw, header, 'outro')).toBe(false);
    expect(verifyMetaSignature(Buffer.from('{"a":"é"}'), header, 's3cret')).toBe(false);
    expect(verifyMetaSignature(raw, 'sha1=abc', 's3cret')).toBe(false);
    expect(verifyMetaSignature(raw, undefined, 's3cret')).toBe(false);
  });
});

describe('normalizeMetaTimestamp', () => {
  it('segundos e milissegundos', () => {
    expect(normalizeMetaTimestamp(1764500003)).toBe(1764500003000);
    expect(normalizeMetaTimestamp(1764500003000)).toBe(1764500003000);
    expect(normalizeMetaTimestamp('x')).toBeNull();
  });
});

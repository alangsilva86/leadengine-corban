import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../whatsapp-media-service', () => ({ saveWhatsAppMedia: vi.fn() }));

import { downloadMetaMedia, isAllowedMetaMediaUrl, META_MEDIA_MAX_BYTES } from '../media';
import { computeMetaWindow } from '../window';

const HOUR = 60 * 60 * 1000;
const now = new Date('2026-11-30T12:00:00Z');
const ago = (hours: number) => new Date(now.getTime() - hours * HOUR);

describe('computeMetaWindow', () => {
  it('24h após a última mensagem do cliente', () => {
    const open = computeMetaWindow({ channel: 'MESSENGER', lastInboundAt: ago(23), humanAgentEnabled: false, now });
    expect(open).toMatchObject({ state: 'OPEN', canSend: true, standardWindowHours: 24, closesAt: new Date(ago(23).getTime() + 24 * HOUR).toISOString() });
    const closed = computeMetaWindow({ channel: 'MESSENGER', lastInboundAt: ago(25), humanAgentEnabled: false, now });
    expect(closed).toMatchObject({ state: 'CLOSED', canSend: false, humanAgentUntil: null });
  });

  it('anúncio: 7 dias a partir do clique', () => {
    const view = computeMetaWindow({
      channel: 'INSTAGRAM',
      lastInboundAt: ago(100),
      referral: { source: 'ADS' },
      referralAt: ago(100),
      humanAgentEnabled: false,
      now,
    });
    expect(view).toMatchObject({ state: 'OPEN', standardWindowHours: 168 });
    // referral orgânico (link m.me) não estende
    expect(computeMetaWindow({ channel: 'INSTAGRAM', lastInboundAt: ago(30), referral: { source: 'SHORTLINK' }, referralAt: ago(30), humanAgentEnabled: false, now }).state).toBe('CLOSED');
  });

  it('Human Agent até 7 dias da última mensagem; depois fechado', () => {
    expect(computeMetaWindow({ channel: 'MESSENGER', lastInboundAt: ago(72), humanAgentEnabled: true, now })).toMatchObject({
      state: 'HUMAN_AGENT',
      canSend: true,
      humanAgentUntil: new Date(ago(72).getTime() + 168 * HOUR).toISOString(),
    });
    expect(computeMetaWindow({ channel: 'MESSENGER', lastInboundAt: ago(170), humanAgentEnabled: true, now }).state).toBe('CLOSED');
  });

  it('sem mensagem do cliente: fechado com explicação', () => {
    const view = computeMetaWindow({ channel: 'INSTAGRAM', lastInboundAt: null, humanAgentEnabled: true, now });
    expect(view).toMatchObject({ state: 'CLOSED', canSend: false, lastInboundAt: null });
    expect(view.reason).toContain('Instagram');
  });
});

describe('mídia da Meta (SSRF)', () => {
  it('só https da CDN da Meta', () => {
    expect(isAllowedMetaMediaUrl('https://scontent.xx.fbcdn.net/v/a.jpg')).toBe(true);
    expect(isAllowedMetaMediaUrl('https://scontent-gru2-1.cdninstagram.com/a.jpg')).toBe(true);
    expect(isAllowedMetaMediaUrl('https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1')).toBe(true);
    expect(isAllowedMetaMediaUrl('https://lookaside.facebook.com/x')).toBe(true);
    expect(isAllowedMetaMediaUrl('http://scontent.xx.fbcdn.net/a.jpg')).toBe(false);
    expect(isAllowedMetaMediaUrl('https://fbcdn.net.evil.com/a.jpg')).toBe(false);
    expect(isAllowedMetaMediaUrl('https://evilfbcdn.net/a.jpg')).toBe(false);
    expect(isAllowedMetaMediaUrl('https://user:pw@scontent.xx.fbcdn.net/a.jpg')).toBe(false);
    expect(isAllowedMetaMediaUrl('https://scontent.xx.fbcdn.net:8443/a.jpg')).toBe(false);
    expect(isAllowedMetaMediaUrl('https://169.254.169.254/latest')).toBe(false);
  });

  it('segue redirecionamento só para host permitido', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/x' } }));
    await expect(downloadMetaMedia('https://lookaside.fbsbx.com/x', fetchImpl)).rejects.toMatchObject({ reason: 'URL_NOT_ALLOWED' });

    const ok = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://scontent.xx.fbcdn.net/a.jpg' } }))
      .mockResolvedValueOnce(new Response(Buffer.from('img'), { status: 200, headers: { 'content-type': 'image/jpeg; charset=binary' } }));
    await expect(downloadMetaMedia('https://lookaside.fbsbx.com/x', ok)).resolves.toMatchObject({ mimeType: 'image/jpeg' });
    expect(ok.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  it('recusa arquivo acima de 25 MB (cabeçalho ou contagem real)', async () => {
    const declared = vi.fn(async () => new Response('x', { status: 200, headers: { 'content-length': String(META_MEDIA_MAX_BYTES + 1) } }));
    await expect(downloadMetaMedia('https://scontent.xx.fbcdn.net/a', declared)).rejects.toMatchObject({ reason: 'TOO_LARGE' });

    const big = new Uint8Array(META_MEDIA_MAX_BYTES + 10);
    const streamed = vi.fn(async () => new Response(new Blob([big]).stream(), { status: 200 }));
    await expect(downloadMetaMedia('https://scontent.xx.fbcdn.net/a', streamed)).rejects.toMatchObject({ reason: 'TOO_LARGE' });
  });
});

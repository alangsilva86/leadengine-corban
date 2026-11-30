import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
  const prisma = {
    contactSocialIdentity: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(async () => ({})) },
    contact: { create: vi.fn(async () => ({ id: 'contact-new' })), update: vi.fn(async () => ({})) },
    message: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    lead: { upsert: vi.fn(async () => ({ id: 'lead-1' })) },
    leadActivity: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: 'activity-1' })) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  return {
    prisma,
    findMessageByExternalId: vi.fn(async () => null),
    updateMessage: vi.fn(async (_tenant: string, id: string, data: Record<string, unknown>) => ({ id, ticketId: 'ticket-x', ...data })),
    findTicketsByContact: vi.fn(async () => []),
    createTicket: vi.fn(async (input: Record<string, unknown>) => ({ id: 'ticket-new', status: 'OPEN', createdAt: new Date(), ...input })),
    updateTicket: vi.fn(async (_tenant: string, id: string, data: Record<string, unknown>) => ({ id, ...data })),
    sendMessage: vi.fn(async (_tenant: string, _user: unknown, input: Record<string, unknown>) => ({
      id: 'msg-1',
      ticketId: input.ticketId,
      direction: input.direction,
      content: input.content,
      externalId: input.externalId,
      metadata: input.metadata,
      createdAt: new Date('2026-11-30T10:00:00Z'),
    })),
    emitMessageUpdatedEvents: vi.fn(async () => undefined),
    storeMetaMedia: vi.fn(),
    getDefaultQueueId: vi.fn(async () => 'queue-default'),
    emitToTenant: vi.fn(),
  };
});

vi.mock('../../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../../lib/prisma', () => ({ prisma: m.prisma }));
vi.mock('../../../../../lib/metrics', () => ({ leadLastContactGauge: { set: vi.fn() } }));
vi.mock('../../../../../lib/socket-registry', () => ({
  emitToTenant: m.emitToTenant,
  emitToTicket: vi.fn(),
  emitToCampaign: vi.fn(),
  emitToUser: vi.fn(),
  emitToAgreement: vi.fn(),
}));
vi.mock('@ticketz/storage', () => ({
  findMessageByExternalId: m.findMessageByExternalId,
  updateMessage: m.updateMessage,
  findTicketsByContact: m.findTicketsByContact,
  createTicket: m.createTicket,
  updateTicket: m.updateTicket,
}));
vi.mock('../../../../ticket-service', () => ({ sendMessage: m.sendMessage, emitMessageUpdatedEvents: m.emitMessageUpdatedEvents }));
vi.mock('../media', () => ({ storeMetaMedia: m.storeMetaMedia }));
vi.mock('../../connection', () => ({ getAssetAccessToken: vi.fn(() => 'page-token') }));
vi.mock('../../../../../features/whatsapp-inbound/services/provisioning', () => ({ getDefaultQueueId: m.getDefaultQueueId }));

import { MetaRetryLaterError, processMetaMessagingEvent } from '../inbound';

const page = {
  id: 'asset-page',
  tenantId: 'tenant-1',
  kind: 'FACEBOOK_PAGE',
  externalId: 'page-1',
  pageId: 'page-1',
  queueId: 'queue-page',
  messagingEnabled: true,
  name: 'Corban Crédito',
  username: null,
  pictureUrl: 'https://scontent.xx.fbcdn.net/page.jpg',
} as never;

const instagram = { ...(page as object), id: 'asset-ig', kind: 'INSTAGRAM_ACCOUNT', externalId: 'ig-1', name: 'Corban', username: 'corban.credito' } as never;

const identity = (overrides: Record<string, unknown> = {}) => ({
  id: 'identity-1',
  tenantId: 'tenant-1',
  contactId: 'contact-1',
  channel: 'MESSENGER',
  assetExternalId: 'page-1',
  scopedId: 'psid-1',
  username: null,
  displayName: 'Maria Silva',
  lastInboundAt: null,
  referral: null,
  referralAt: null,
  ...overrides,
});

const occurredAt = new Date('2026-11-30T10:00:00Z');
const inbound = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  sender: { id: 'psid-1' },
  recipient: { id: 'page-1' },
  timestamp: occurredAt.getTime(),
  message: { mid: 'm1', ...message },
  ...extra,
});

const profileFetch = (body: Record<string, unknown>) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

const sentInput = () => m.sendMessage.mock.calls[0]![2] as Record<string, any>;
const createdTicket = () => m.createTicket.mock.calls[0]![0] as Record<string, any>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('META_APP_ID', 'our-app');
  vi.stubEnv('META_APP_SECRET', 'secret');
  m.prisma.contactSocialIdentity.findUnique.mockResolvedValue(identity());
  m.prisma.contactSocialIdentity.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => identity({ ...data, id: 'identity-new' }));
  m.prisma.$transaction.mockImplementation(async (fn: (tx: typeof m.prisma) => unknown) => fn(m.prisma));
  m.findMessageByExternalId.mockResolvedValue(null);
  m.findTicketsByContact.mockResolvedValue([]);
  m.prisma.message.findFirst.mockResolvedValue(null);
  m.prisma.message.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mensagem recebida', () => {
  it('cliente novo: perfil do Messenger, contato CHAT, identidade, ticket MESSENGER na fila do ativo, mensagem, lead', async () => {
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce(null);
    const fetchImpl = profileFetch({ first_name: 'Maria', last_name: 'Silva', profile_pic: 'https://scontent.xx.fbcdn.net/p.jpg' });

    await expect(processMetaMessagingEvent({ asset: page, event: inbound({ text: 'oi' }), occurredAt, fetchImpl })).resolves.toBe('processed');

    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toContain('/psid-1?fields=first_name%2Clast_name%2Cprofile_pic');
    expect(m.prisma.contact.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ tenantId: 'tenant-1', fullName: 'Maria Silva', source: 'CHAT' }) })
    );
    const contactData = (m.prisma.contact.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(contactData).not.toHaveProperty('primaryPhone');
    expect(m.prisma.contactSocialIdentity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ channel: 'MESSENGER', assetExternalId: 'page-1', scopedId: 'psid-1', contactId: 'contact-new' }),
    });

    expect(createdTicket()).toMatchObject({
      tenantId: 'tenant-1',
      channel: 'MESSENGER',
      queueId: 'queue-page',
      metadata: {
        meta: {
          channel: 'MESSENGER',
          assetId: 'asset-page',
          assetExternalId: 'page-1',
          pageId: 'page-1',
          scopedId: 'psid-1',
          username: null,
          assetName: 'Corban Crédito',
          assetUsername: null,
          assetPictureUrl: 'https://scontent.xx.fbcdn.net/page.jpg',
          referral: null,
        },
      },
    });
    expect(m.emitToTenant).toHaveBeenCalledWith('tenant-1', 'ticket.created', expect.anything());

    expect(m.sendMessage).toHaveBeenCalledWith('tenant-1', undefined, expect.objectContaining({ direction: 'INBOUND', externalId: 'm1', type: 'TEXT', content: 'oi' }));
    expect(sentInput().metadata.meta).toMatchObject({ channel: 'MESSENGER', mid: 'm1', scopedId: 'psid-1' });

    expect(m.prisma.contactSocialIdentity.update).toHaveBeenCalledWith({ where: { id: 'identity-new' }, data: { lastInboundAt: occurredAt } });
    expect(m.prisma.lead.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ source: 'SOCIAL_MEDIA' }) }));
    expect(m.prisma.leadActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'CONTACTED', title: 'Mensagem recebida pelo Messenger' }),
    });
    expect(m.emitToTenant).toHaveBeenCalledWith('tenant-1', 'leads.updated', expect.anything());
  });

  it('perfil indisponível: nome genérico; Instagram usa @username', async () => {
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce(null);
    await processMetaMessagingEvent({
      asset: page,
      event: inbound({ text: 'oi' }),
      occurredAt,
      fetchImpl: vi.fn(async () => new Response('{"error":{"code":230,"message":"no"}}', { status: 400 })),
    });
    expect(m.prisma.contact.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ fullName: 'Cliente do Messenger' }) }));

    vi.clearAllMocks();
    m.prisma.$transaction.mockImplementation(async (fn: (tx: typeof m.prisma) => unknown) => fn(m.prisma));
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce(null);
    m.prisma.contactSocialIdentity.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => identity({ ...data }));
    const fetchImpl = profileFetch({ username: 'maria.s' });
    await processMetaMessagingEvent({ asset: instagram, event: { ...inbound({ text: 'oi' }), recipient: { id: 'ig-1' } }, occurredAt, fetchImpl });
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toContain('fields=name%2Cusername%2Cprofile_pic');
    expect(m.prisma.contact.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ fullName: '@maria.s' }) }));
    // username = @ do cliente; assetUsername = o nosso @ (via @conta).
    expect(createdTicket()).toMatchObject({
      channel: 'INSTAGRAM',
      metadata: { meta: { channel: 'INSTAGRAM', username: '@maria.s', assetName: 'Corban', assetUsername: '@corban.credito' } },
    });
  });

  it('um ticket por canal: contato com ticket aberto no WhatsApp ganha ticket separado do Messenger', async () => {
    m.findTicketsByContact.mockResolvedValueOnce([
      { id: 'ticket-wa', channel: 'WHATSAPP', status: 'OPEN', metadata: {}, createdAt: new Date() },
    ]);
    await processMetaMessagingEvent({ asset: page, event: inbound({ text: 'oi' }), occurredAt });
    expect(m.createTicket).toHaveBeenCalledTimes(1);
    expect(createdTicket()).toMatchObject({ channel: 'MESSENGER', contactId: 'contact-1' });
    expect(sentInput().ticketId).toBe('ticket-new');
  });

  it('reaproveita o ticket aberto do mesmo canal e ativo', async () => {
    const meta = { channel: 'MESSENGER', assetId: 'asset-page', assetExternalId: 'page-1', pageId: 'page-1', scopedId: 'psid-1' };
    m.findTicketsByContact.mockResolvedValueOnce([
      { id: 'ticket-other-page', channel: 'MESSENGER', status: 'OPEN', metadata: { meta: { ...meta, assetExternalId: 'page-2' } }, createdAt: new Date() },
      { id: 'ticket-closed', channel: 'MESSENGER', status: 'CLOSED', metadata: { meta }, createdAt: new Date() },
      { id: 'ticket-open', channel: 'MESSENGER', status: 'OPEN', metadata: { meta }, createdAt: new Date() },
    ]);
    await processMetaMessagingEvent({ asset: page, event: inbound({ text: 'de novo' }), occurredAt });
    expect(m.createTicket).not.toHaveBeenCalled();
    expect(sentInput().ticketId).toBe('ticket-open');
    // Ticket antigo ganha os dados do ativo para o "via @conta".
    expect(m.updateTicket).toHaveBeenCalledWith('tenant-1', 'ticket-open', {
      metadata: { meta: expect.objectContaining({ assetName: 'Corban Crédito', assetPictureUrl: 'https://scontent.xx.fbcdn.net/page.jpg' }) },
    });

    // Já atualizado: não grava de novo.
    m.updateTicket.mockClear();
    const fresh = { ...meta, username: null, assetName: 'Corban Crédito', assetUsername: null, assetPictureUrl: 'https://scontent.xx.fbcdn.net/page.jpg', referral: null };
    m.findTicketsByContact.mockResolvedValueOnce([{ id: 'ticket-open', channel: 'MESSENGER', status: 'OPEN', metadata: { meta: fresh }, createdAt: new Date() }]);
    await processMetaMessagingEvent({ asset: page, event: inbound({ mid: 'm2', text: 'mais' }), occurredAt });
    expect(m.updateTicket).not.toHaveBeenCalled();
  });

  it('fila do ativo inexistente: usa a fila padrão do tenant', async () => {
    const { NotFoundError } = await import('@ticketz/core');
    m.createTicket.mockRejectedValueOnce(new NotFoundError('Queue', 'queue-page'));
    await processMetaMessagingEvent({ asset: page, event: inbound({ text: 'oi' }), occurredAt });
    expect(m.createTicket.mock.calls[1]![0]).toMatchObject({ queueId: 'queue-default' });
  });

  it('imagem: baixa para o storage e grava como IMAGE', async () => {
    m.storeMetaMedia.mockResolvedValueOnce({ ok: true, mediaUrl: 'https://storage/x.jpg', expiresInSeconds: 900, mimeType: 'image/jpeg', size: 10 });
    const url = 'https://scontent.xx.fbcdn.net/v/t1/abc.jpg';
    await processMetaMessagingEvent({ asset: page, event: inbound({ attachments: [{ type: 'image', payload: { url } }] }), occurredAt });
    expect(m.storeMetaMedia).toHaveBeenCalledWith(expect.objectContaining({ url, tenantId: 'tenant-1', messageId: 'm1' }));
    expect(sentInput()).toMatchObject({ type: 'IMAGE', mediaUrl: 'https://storage/x.jpg', mediaMimeType: 'image/jpeg', content: '[Imagem]' });
    expect(sentInput().metadata.media).toMatchObject({ url: 'https://storage/x.jpg', urlExpiresInSeconds: 900 });
  });

  it('mídia que não baixou: mensagem mantida com metadata.media.unavailable', async () => {
    m.storeMetaMedia.mockResolvedValueOnce({ ok: false, reason: 'TOO_LARGE' });
    await processMetaMessagingEvent({
      asset: page,
      event: inbound({ attachments: [{ type: 'video', payload: { url: 'https://video.xx.fbcdn.net/v.mp4' } }] }),
      occurredAt,
    });
    expect(sentInput()).toMatchObject({ type: 'VIDEO' });
    expect(sentInput()).not.toHaveProperty('mediaUrl');
    expect(sentInput().metadata.media).toEqual({ unavailable: true, reason: 'TOO_LARGE', kind: 'video' });
  });

  it('compartilhamento e menção em story viram texto descritivo', async () => {
    await processMetaMessagingEvent({
      asset: instagram,
      event: { ...inbound({ attachments: [{ type: 'story_mention', payload: { url: 'https://lookaside.fbsbx.com/s' } }] }), recipient: { id: 'ig-1' } },
      occurredAt,
    });
    expect(sentInput()).toMatchObject({ type: 'TEXT', content: 'Mencionou você em um story' });
    expect(sentInput().metadata.meta.storyMention).toEqual({ url: 'https://lookaside.fbsbx.com/s' });
    expect(m.storeMetaMedia).not.toHaveBeenCalled();
  });

  it('referral de anúncio: identidade, ticket, mensagem e lead PAID_ADS', async () => {
    const referral = {
      ref: 'promo',
      source: 'ADS',
      type: 'OPEN_THREAD',
      ad_id: 'ad-1',
      ads_context_data: { ad_title: 'Crédito consignado', photo_url: 'https://scontent.xx.fbcdn.net/ad.jpg', post_id: 'post-1' },
    };
    await processMetaMessagingEvent({ asset: page, event: inbound({ text: 'Quero saber mais', referral }), occurredAt });
    const normalized = {
      source: 'ADS',
      type: 'OPEN_THREAD',
      adId: 'ad-1',
      adTitle: 'Crédito consignado',
      photoUrl: 'https://scontent.xx.fbcdn.net/ad.jpg',
      videoUrl: null,
      postId: 'post-1',
      ref: 'promo',
    };
    expect(createdTicket().metadata.meta.referral).toEqual(normalized);
    expect(sentInput().metadata.meta.referral).toEqual(normalized);
    expect(m.prisma.contactSocialIdentity.update).toHaveBeenCalledWith({
      where: { id: 'identity-1' },
      data: { lastInboundAt: occurredAt, referral: normalized, referralAt: occurredAt },
    });
    expect(m.prisma.lead.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ source: 'PAID_ADS' }) }));
  });

  it('mensagem já gravada (reprocessamento): não duplica', async () => {
    m.findMessageByExternalId.mockResolvedValueOnce({ id: 'msg-old', ticketId: 'ticket-new', createdAt: occurredAt, metadata: {} });
    await processMetaMessagingEvent({ asset: page, event: inbound({ text: 'oi' }), occurredAt });
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(m.prisma.leadActivity.findFirst).toHaveBeenCalled();
  });
});

describe('ecos', () => {
  const echo = (appId?: string) => ({
    sender: { id: 'page-1' },
    recipient: { id: 'psid-1' },
    timestamp: occurredAt.getTime(),
    message: { mid: 'echo-1', text: 'Respondido pelo Business Suite', is_echo: true, ...(appId ? { app_id: appId } : {}) },
  });

  it('resposta dada no Meta Business Suite: OUTBOUND sem despacho (sem usuário, externalId = mid)', async () => {
    await expect(processMetaMessagingEvent({ asset: page, event: echo('263902037430900'), occurredAt })).resolves.toBe('processed');
    expect(m.sendMessage).toHaveBeenCalledWith(
      'tenant-1',
      undefined,
      expect.objectContaining({ direction: 'OUTBOUND', externalId: 'echo-1', content: 'Respondido pelo Business Suite' })
    );
    expect(sentInput().metadata.meta).toMatchObject({ echo: true, source: 'META_INBOX' });
    expect(m.prisma.lead.upsert).not.toHaveBeenCalled();
    expect(m.prisma.contactSocialIdentity.update).not.toHaveBeenCalled();
  });

  it('eco do nosso envio já conciliado: nada a fazer', async () => {
    m.findMessageByExternalId.mockResolvedValueOnce({ id: 'msg-ours', ticketId: 't', metadata: {} });
    await expect(processMetaMessagingEvent({ asset: page, event: echo('our-app'), occurredAt })).resolves.toBe('processed');
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('eco do nosso app antes de gravarmos o message_id: tenta de novo; sem envio pendente, ignora', async () => {
    m.prisma.message.findFirst.mockResolvedValueOnce({ id: 'pending' } as never);
    await expect(processMetaMessagingEvent({ asset: page, event: echo('our-app'), occurredAt })).rejects.toBeInstanceOf(MetaRetryLaterError);

    await expect(processMetaMessagingEvent({ asset: page, event: echo('our-app'), occurredAt })).resolves.toBe('ignored');
    expect(m.sendMessage).not.toHaveBeenCalled();
  });
});

describe('status, reação e exclusão', () => {
  it('read: promove para READ as nossas mensagens até o watermark e emite atualização', async () => {
    m.prisma.message.findMany.mockResolvedValueOnce([{ id: 'out-1', ticketId: 'ticket-1' }] as never);
    const watermark = occurredAt.getTime();
    await processMetaMessagingEvent({
      asset: page,
      event: { sender: { id: 'psid-1' }, recipient: { id: 'page-1' }, timestamp: watermark, read: { watermark } },
      occurredAt,
    });
    const where = (m.prisma.message.findMany.mock.calls[0] as unknown as [{ where: Record<string, any> }])[0].where;
    expect(where).toMatchObject({
      tenantId: 'tenant-1',
      contactId: 'contact-1',
      direction: 'OUTBOUND',
      status: { in: ['SENT', 'DELIVERED'] },
      ticket: { channel: 'MESSENGER', metadata: { path: ['meta', 'assetExternalId'], equals: 'page-1' } },
      OR: [{ createdAt: { lte: new Date(watermark) } }],
    });
    expect(m.updateMessage).toHaveBeenCalledWith('tenant-1', 'out-1', { status: 'READ', readAt: new Date(watermark) });
    expect(m.emitMessageUpdatedEvents).toHaveBeenCalledWith('tenant-1', 'ticket-1', expect.objectContaining({ id: 'out-1', status: 'READ' }));
  });

  it('delivery: mids e watermark → DELIVERED só para SENT', async () => {
    m.prisma.message.findMany.mockResolvedValueOnce([{ id: 'out-2', ticketId: 'ticket-1' }] as never);
    await processMetaMessagingEvent({
      asset: page,
      event: { sender: { id: 'psid-1' }, recipient: { id: 'page-1' }, delivery: { mids: ['mid-a'], watermark: 1764500000000 } },
      occurredAt,
    });
    const where = (m.prisma.message.findMany.mock.calls[0] as unknown as [{ where: Record<string, any> }])[0].where;
    expect(where.status).toEqual({ in: ['SENT'] });
    expect(where.OR).toEqual([{ externalId: { in: ['mid-a'] } }, { createdAt: { lte: new Date(1764500000000) } }]);
    expect(m.updateMessage).toHaveBeenCalledWith('tenant-1', 'out-2', { status: 'DELIVERED', deliveredAt: new Date(1764500000000) });
  });

  it('read de identidade desconhecida: ignorado', async () => {
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce(null);
    await expect(
      processMetaMessagingEvent({ asset: page, event: { sender: { id: 'psid-x' }, read: { watermark: 1 } }, occurredAt })
    ).resolves.toBe('ignored');
    expect(m.prisma.message.findMany).not.toHaveBeenCalled();
  });

  it('reação e remoção da reação ficam em metadata.meta.reactions', async () => {
    m.findMessageByExternalId.mockResolvedValueOnce({ id: 'out-1', ticketId: 'ticket-1', metadata: { meta: { channel: 'MESSENGER' } } });
    await processMetaMessagingEvent({
      asset: page,
      event: { sender: { id: 'psid-1' }, reaction: { mid: 'out-mid', action: 'react', reaction: 'love', emoji: '❤️' } },
      occurredAt,
    });
    expect(m.updateMessage).toHaveBeenCalledWith('tenant-1', 'out-1', {
      metadata: { meta: { channel: 'MESSENGER', reactions: [{ from: 'psid-1', emoji: '❤️', reaction: 'love', at: occurredAt.toISOString() }] } },
    });

    m.findMessageByExternalId.mockResolvedValueOnce({
      id: 'out-1',
      ticketId: 'ticket-1',
      metadata: { meta: { reactions: [{ from: 'psid-1', emoji: '❤️' }] } },
    });
    await processMetaMessagingEvent({ asset: page, event: { sender: { id: 'psid-1' }, reaction: { mid: 'out-mid', action: 'unreact' } }, occurredAt });
    expect(m.updateMessage).toHaveBeenLastCalledWith('tenant-1', 'out-1', { metadata: { meta: { reactions: [] } } });
  });

  it('mensagem apagada pelo cliente: metadata.deleted', async () => {
    m.findMessageByExternalId.mockResolvedValueOnce({ id: 'in-1', ticketId: 'ticket-1', metadata: {} });
    await processMetaMessagingEvent({ asset: page, event: inbound({ is_deleted: true }), occurredAt });
    expect(m.updateMessage).toHaveBeenCalledWith('tenant-1', 'in-1', {
      metadata: { deleted: true, deletedAt: occurredAt.toISOString(), meta: { deleted: true, deletedAt: occurredAt.toISOString() } },
    });
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it('messaging_referrals numa conversa aberta: grava o anúncio na identidade e no ticket', async () => {
    const meta = { channel: 'MESSENGER', assetId: 'asset-page', assetExternalId: 'page-1', pageId: 'page-1', scopedId: 'psid-1' };
    m.findTicketsByContact.mockResolvedValueOnce([{ id: 'ticket-open', channel: 'MESSENGER', status: 'OPEN', metadata: { meta }, createdAt: new Date() }]);
    await processMetaMessagingEvent({
      asset: page,
      event: { sender: { id: 'psid-1' }, timestamp: occurredAt.getTime(), referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: 'ad-9' } },
      occurredAt,
    });
    expect(m.prisma.contactSocialIdentity.update).toHaveBeenCalledWith({
      where: { id: 'identity-1' },
      data: { referral: expect.objectContaining({ adId: 'ad-9', source: 'ADS' }), referralAt: occurredAt },
    });
    expect(m.updateTicket).toHaveBeenCalledWith('tenant-1', 'ticket-open', {
      metadata: { meta: expect.objectContaining({ referral: expect.objectContaining({ adId: 'ad-9' }) }) },
    });
    expect(m.sendMessage).not.toHaveBeenCalled();
  });
});

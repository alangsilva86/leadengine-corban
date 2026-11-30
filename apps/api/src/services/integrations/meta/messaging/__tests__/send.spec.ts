import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  prisma: {
    metaAsset: { findFirst: vi.fn() },
    contactSocialIdentity: { findUnique: vi.fn() },
    contact: { findFirst: vi.fn() },
    whatsAppInstance: { findUnique: vi.fn() },
  },
  storageFindTicketById: vi.fn(),
  storageCreateMessage: vi.fn(),
  storageUpdateMessage: vi.fn(),
  assertWhatsAppSendAllowed: vi.fn(),
  markAssetIssue: vi.fn(async () => null),
  fetch: vi.fn(),
}));

vi.mock('../../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../../lib/socket-registry', () => ({
  emitToAgreement: vi.fn(),
  emitToCampaign: vi.fn(),
  emitToTenant: vi.fn(),
  emitToTicket: vi.fn(),
  emitToUser: vi.fn(),
}));
vi.mock('../../../../../lib/prisma', () => ({ prisma: m.prisma }));
vi.mock('@ticketz/storage', () => ({
  assignTicket: vi.fn(),
  closeTicket: vi.fn(),
  createMessage: m.storageCreateMessage,
  createTicket: vi.fn(),
  findTicketById: m.storageFindTicketById,
  findTicketsByContact: vi.fn(),
  findMessageByExternalId: vi.fn(),
  findMessageByIdempotencyKey: vi.fn(async () => null),
  listMessages: vi.fn(),
  listTickets: vi.fn(),
  updateMessage: m.storageUpdateMessage,
  updateTicket: vi.fn(),
}));
vi.mock('../../../../tickets/whatsapp-policy', () => ({ assertWhatsAppSendAllowed: m.assertWhatsAppSendAllowed }));
vi.mock('../../connection', () => ({ getAssetAccessToken: vi.fn(() => 'page-token'), markAssetIssue: m.markAssetIssue }));

import { sendMessage } from '../../../../ticket-service';

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;

const meta = { channel: 'MESSENGER', assetId: 'asset-page', assetExternalId: 'page-1', pageId: 'page-1', scopedId: 'psid-1' };
const ticket = (overrides: Record<string, unknown> = {}) => ({
  id: 'ticket-1',
  tenantId: 'tenant-1',
  contactId: 'contact-1',
  channel: 'MESSENGER',
  status: 'OPEN',
  metadata: { meta },
  updatedAt: new Date(),
  lastMessageAt: new Date(),
  lastMessagePreview: null,
  ...overrides,
});
const asset = { id: 'asset-page', tenantId: 'tenant-1', kind: 'FACEBOOK_PAGE', externalId: 'page-1', pageId: 'page-1', messagingEnabled: true };
const pendingMessage = {
  id: 'message-1',
  ticketId: 'ticket-1',
  direction: 'OUTBOUND',
  content: 'Olá',
  metadata: {},
  createdAt: new Date(),
  updatedAt: new Date(),
  status: 'PENDING',
};

const graphOk = (messageId = 'm_out_1') =>
  new Response(JSON.stringify({ recipient_id: 'psid-1', message_id: messageId }), { status: 200, headers: { 'content-type': 'application/json' } });
const graphError = (error: Record<string, unknown>) => new Response(JSON.stringify({ error }), { status: 400 });

const sentBodies = () => m.fetch.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)) as Record<string, any>);

const outbound = (extra: Record<string, unknown> = {}) => ({
  ticketId: 'ticket-1',
  type: 'TEXT' as const,
  direction: 'OUTBOUND' as const,
  content: 'Olá',
  metadata: {},
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('META_APP_ID', 'our-app');
  vi.stubEnv('META_APP_SECRET', 'secret');
  vi.stubEnv('META_HUMAN_AGENT_ENABLED', '');
  vi.stubEnv('S3_ENDPOINT', 'https://storage.example.com');
  vi.stubGlobal('fetch', m.fetch);
  m.fetch.mockResolvedValue(graphOk());
  m.storageFindTicketById.mockResolvedValue(ticket());
  m.storageCreateMessage.mockResolvedValue(pendingMessage);
  m.storageUpdateMessage.mockImplementation(async (_tenant: string, _id: string, data: Record<string, unknown>) => ({ ...pendingMessage, ...data }));
  m.prisma.metaAsset.findFirst.mockResolvedValue(asset);
  m.prisma.contactSocialIdentity.findUnique.mockResolvedValue({ id: 'identity-1', lastInboundAt: new Date(NOW - HOUR), referral: null, referralAt: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('envio pelo Messenger/Instagram (send-message.ts → transporte da Meta)', () => {
  it('dentro da janela: POST /{page-id}/messages com RESPONSE, externalId = message_id, status SENT', async () => {
    const message = await sendMessage('tenant-1', 'user-1', outbound({ instanceId: 'wa-instance-ignored' }));

    const [url, init] = m.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('https://graph.facebook.com/v27.0/page-1/messages');
    expect(url).toContain('appsecret_proof=');
    expect(init.method).toBe('POST');
    expect(sentBodies()[0]).toEqual({ recipient: { id: 'psid-1' }, messaging_type: 'RESPONSE', message: { text: 'Olá' } });

    expect(m.storageCreateMessage).toHaveBeenCalledWith('tenant-1', 'ticket-1', expect.objectContaining({ status: 'PENDING', direction: 'OUTBOUND' }));
    expect(m.storageCreateMessage.mock.calls[0]![2]).not.toHaveProperty('instanceId');
    expect(m.storageUpdateMessage).toHaveBeenCalledWith(
      'tenant-1',
      'message-1',
      expect.objectContaining({ status: 'SENT', externalId: 'm_out_1', metadata: expect.objectContaining({ meta: expect.objectContaining({ mode: 'RESPONSE' }) }) })
    );
    expect(message.status).toBe('SENT');
    // Nada da política/instância do WhatsApp.
    expect(m.assertWhatsAppSendAllowed).not.toHaveBeenCalled();
    expect(m.prisma.whatsAppInstance.findUnique).not.toHaveBeenCalled();
    expect(m.prisma.contact.findFirst).not.toHaveBeenCalled();
  });

  it('conversa de anúncio: janela de 7 dias', async () => {
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce({
      id: 'identity-1',
      lastInboundAt: new Date(NOW - 3 * 24 * HOUR),
      referral: { source: 'ADS', adId: 'ad-1' },
      referralAt: new Date(NOW - 3 * 24 * HOUR),
    });
    await sendMessage('tenant-1', 'user-1', outbound());
    expect(sentBodies()[0]).toMatchObject({ messaging_type: 'RESPONSE' });
  });

  it('fora das 24h com Human Agent: MESSAGE_TAG HUMAN_AGENT', async () => {
    vi.stubEnv('META_HUMAN_AGENT_ENABLED', 'true');
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce({ id: 'identity-1', lastInboundAt: new Date(NOW - 3 * 24 * HOUR), referral: null, referralAt: null });
    await sendMessage('tenant-1', 'user-1', outbound());
    expect(sentBodies()[0]).toEqual({ recipient: { id: 'psid-1' }, messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT', message: { text: 'Olá' } });
    expect(m.storageUpdateMessage).toHaveBeenCalledWith(
      'tenant-1',
      'message-1',
      expect.objectContaining({ metadata: expect.objectContaining({ meta: expect.objectContaining({ mode: 'HUMAN_AGENT', tag: 'HUMAN_AGENT' }) }) })
    );
  });

  it('janela fechada: 409 META_WINDOW_CLOSED com a frase pronta, sem gravar nem chamar a Meta', async () => {
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce({ id: 'identity-1', lastInboundAt: new Date(NOW - 3 * 24 * HOUR), referral: null, referralAt: null });
    await expect(sendMessage('tenant-1', 'user-1', outbound())).rejects.toMatchObject({
      status: 409,
      code: 'META_WINDOW_CLOSED',
      message: expect.stringContaining('janela de resposta desta conversa fechou'),
    });
    expect(m.storageCreateMessage).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it('Human Agent não vale para envio automático (sem usuário)', async () => {
    vi.stubEnv('META_HUMAN_AGENT_ENABLED', 'true');
    m.prisma.contactSocialIdentity.findUnique.mockResolvedValueOnce({ id: 'identity-1', lastInboundAt: new Date(NOW - 3 * 24 * HOUR), referral: null, referralAt: null });
    await expect(sendMessage('tenant-1', undefined, outbound())).rejects.toMatchObject({ status: 409, code: 'META_WINDOW_CLOSED' });
  });

  it('Instagram: texto acima de 1000 bytes → 400 com mensagem clara', async () => {
    m.storageFindTicketById.mockResolvedValueOnce(ticket({ channel: 'INSTAGRAM', metadata: { meta: { ...meta, channel: 'INSTAGRAM', assetExternalId: 'ig-1' } } }));
    await expect(sendMessage('tenant-1', 'user-1', outbound({ content: 'é'.repeat(501) }))).rejects.toMatchObject({
      status: 400,
      code: 'META_TEXT_TOO_LONG',
      message: expect.stringContaining('1000 bytes'),
    });
    expect(m.storageCreateMessage).not.toHaveBeenCalled();
  });

  it('Messenger: limite de 2000 caracteres', async () => {
    await expect(sendMessage('tenant-1', 'user-1', outbound({ content: 'a'.repeat(2001) }))).rejects.toMatchObject({ status: 400, code: 'META_TEXT_TOO_LONG' });
    await expect(sendMessage('tenant-1', 'user-1', outbound({ content: 'é'.repeat(2000) }))).resolves.toBeTruthy();
  });

  it('mídia: anexo pela URL do nosso storage e a legenda numa segunda mensagem', async () => {
    m.fetch.mockResolvedValueOnce(graphOk('m_att')).mockResolvedValueOnce(graphOk('m_caption'));
    const mediaUrl = 'https://storage.example.com/bucket/whatsapp/x.jpg?sig=1';
    await sendMessage('tenant-1', 'user-1', outbound({ type: 'IMAGE', content: undefined, caption: 'Veja', mediaUrl }));
    expect(sentBodies()).toEqual([
      { recipient: { id: 'psid-1' }, messaging_type: 'RESPONSE', message: { attachment: { type: 'image', payload: { url: mediaUrl, is_reusable: false } } } },
      { recipient: { id: 'psid-1' }, messaging_type: 'RESPONSE', message: { text: 'Veja' } },
    ]);
    expect(m.storageUpdateMessage).toHaveBeenCalledWith(
      'tenant-1',
      'message-1',
      expect.objectContaining({ externalId: 'm_att', metadata: expect.objectContaining({ meta: expect.objectContaining({ captionMessageId: 'm_caption' }) }) })
    );
  });

  it('mídia de fora do nosso storage: 400 MEDIA_URL_NOT_ALLOWED', async () => {
    await expect(
      sendMessage('tenant-1', 'user-1', outbound({ type: 'DOCUMENT', mediaUrl: 'https://evil.example.org/a.pdf' }))
    ).rejects.toMatchObject({ code: 'MEDIA_URL_NOT_ALLOWED' });
    expect(m.storageCreateMessage).not.toHaveBeenCalled();
  });

  it('erro de token da Graph: mensagem FAILED com o problema, ativo marcado e 502 META_SEND_FAILED', async () => {
    m.fetch.mockResolvedValueOnce(graphError({ code: 190, message: 'Error validating access token', fbtrace_id: 'trace-1' }));
    await expect(sendMessage('tenant-1', 'user-1', outbound())).rejects.toMatchObject({
      status: 502,
      code: 'META_SEND_FAILED',
      details: { issue: expect.objectContaining({ code: 'TOKEN_INVALID', title: 'A autorização da Meta expirou' }) },
    });
    const failure = m.storageUpdateMessage.mock.calls.find((call) => (call[2] as { status?: string }).status === 'FAILED')!;
    expect((failure[2] as { metadata: { meta: Record<string, any> } }).metadata.meta.error).toMatchObject({
      issue: { code: 'TOKEN_INVALID' },
      technical: { code: 190, fbtraceId: 'trace-1' },
    });
    expect(m.markAssetIssue).toHaveBeenCalledWith('asset-page', expect.objectContaining({ category: 'TOKEN_INVALID' }));
  });

  it('erro transitório/da janela na Graph: FAILED e 502, sem marcar o ativo', async () => {
    m.fetch.mockResolvedValueOnce(graphError({ code: 10, error_subcode: 2018278, message: 'outside of allowed window' }));
    await expect(sendMessage('tenant-1', 'user-1', outbound())).rejects.toMatchObject({
      status: 502,
      details: { issue: expect.objectContaining({ code: 'OUTSIDE_WINDOW' }) },
    });
    expect(m.markAssetIssue).not.toHaveBeenCalled();
  });

  it('ativo desconectado do LeadEngine: 409 sem gravar', async () => {
    m.prisma.metaAsset.findFirst.mockResolvedValueOnce(null);
    await expect(sendMessage('tenant-1', 'user-1', outbound())).rejects.toMatchObject({ status: 409, code: 'META_ASSET_DISCONNECTED' });
    expect(m.storageCreateMessage).not.toHaveBeenCalled();
  });

  it('eco do provedor (sem usuário, com externalId) não despacha', async () => {
    m.storageCreateMessage.mockResolvedValueOnce({ ...pendingMessage, status: 'SENT', externalId: 'echo-1' });
    await sendMessage('tenant-1', undefined, outbound({ externalId: 'echo-1' }));
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.prisma.metaAsset.findFirst).not.toHaveBeenCalled();
    expect(m.storageCreateMessage).toHaveBeenCalledWith('tenant-1', 'ticket-1', expect.objectContaining({ status: 'SENT', externalId: 'echo-1' }));
  });
});

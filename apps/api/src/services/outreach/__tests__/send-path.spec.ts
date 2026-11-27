import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const m = vi.hoisted(() => ({
  assertWhatsAppSendAllowed: vi.fn(),
  recordOutcome: vi.fn(async () => undefined),
  recordFailure: vi.fn(async () => undefined),
  storageFindTicketById: vi.fn(),
  storageCreateMessage: vi.fn(),
  storageUpdateMessage: vi.fn(),
  findTicketsByContact: vi.fn(),
  storageCreateTicket: vi.fn(),
  recordCircuitFailure: vi.fn(() => ({ opened: false, failureCount: 1 })),
  prisma: {
    contact: { findFirst: vi.fn() },
    whatsAppInstance: { findUnique: vi.fn() },
    queue: { findFirst: vi.fn(async () => ({ id: 'queue-1' })) },
  },
}));

vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../lib/socket-registry', () => ({
  emitToAgreement: vi.fn(),
  emitToCampaign: vi.fn(),
  emitToTenant: vi.fn(),
  emitToTicket: vi.fn(),
  emitToUser: vi.fn(),
}));
vi.mock('../../../lib/prisma', () => ({ prisma: m.prisma }));
vi.mock('../../../lib/metrics', () => ({
  whatsappOutboundMetrics: { incTotal: vi.fn(), observeLatency: vi.fn() },
  whatsappOutboundDeliverySuccessCounter: { inc: vi.fn() },
  whatsappSocketReconnectsCounter: { inc: vi.fn() },
}));
vi.mock('../../../utils/circuit-breaker', () => ({
  assertCircuitClosed: vi.fn(),
  buildCircuitBreakerKey: vi.fn(() => 'circuit-key'),
  getCircuitBreakerConfig: vi.fn(() => ({ windowMs: 1000, cooldownMs: 1000 })),
  recordCircuitFailure: m.recordCircuitFailure,
  recordCircuitSuccess: vi.fn(() => false),
}));
vi.mock('@ticketz/storage', () => ({
  assignTicket: vi.fn(),
  closeTicket: vi.fn(),
  createMessage: m.storageCreateMessage,
  createTicket: m.storageCreateTicket,
  findTicketById: m.storageFindTicketById,
  findTicketsByContact: m.findTicketsByContact,
  findMessageByExternalId: vi.fn(),
  findMessageByIdempotencyKey: vi.fn(async () => null),
  listMessages: vi.fn(),
  listTickets: vi.fn(),
  updateMessage: m.storageUpdateMessage,
  updateTicket: vi.fn(),
}));
vi.mock('../../tickets/whatsapp-policy', () => ({ assertWhatsAppSendAllowed: m.assertWhatsAppSendAllowed }));
vi.mock('../policy', async () => {
  const actual = await vi.importActual<typeof import('../policy')>('../policy');
  return { ...actual, recordOutreachSendOutcome: m.recordOutcome, recordOutreachSendFailure: m.recordFailure };
});

import { sendMessage, sendToContact } from '../../ticket-service';
import { OutreachPolicyError } from '../errors';
import { WhatsAppBrokerError } from '../../whatsapp-broker-client';

const ticket = {
  id: 'ticket-1',
  tenantId: 'tenant-1',
  contactId: 'contact-1',
  channel: 'WHATSAPP',
  status: 'OPEN',
  metadata: { whatsappInstanceId: 'inst-1' },
  updatedAt: new Date(),
  lastMessageAt: new Date(),
  lastMessagePreview: null,
};
const message = {
  id: 'message-1',
  ticketId: 'ticket-1',
  direction: 'OUTBOUND',
  content: 'Olá',
  metadata: {},
  createdAt: new Date(),
  updatedAt: new Date(),
  status: 'PENDING',
  instanceId: 'inst-1',
};
const decision = { kind: 'FIRST_CONTACT', tenantId: 'tenant-1', contactId: 'contact-1', instanceId: 'inst-1', phone: '+5511988887777', reserved: true };

beforeEach(() => {
  vi.clearAllMocks();
  m.storageFindTicketById.mockResolvedValue(ticket);
  m.storageCreateMessage.mockResolvedValue(message);
  m.storageUpdateMessage.mockImplementation(async (_tenant: string, _id: string, data: Record<string, unknown>) => ({ ...message, ...data }));
  m.prisma.contact.findFirst.mockResolvedValue({ id: 'contact-1', tenantId: 'tenant-1', primaryPhone: '+5511988887777' });
  m.prisma.whatsAppInstance.findUnique.mockResolvedValue({ id: 'inst-1', tenantId: 'tenant-1', brokerId: 'broker-1' });
  m.assertWhatsAppSendAllowed.mockResolvedValue(decision);
});

const transportOk = () => ({
  sendMessage: vi.fn(async () => ({ externalId: 'wamid-1', status: 'SENT', timestamp: new Date().toISOString() })),
});

const outbound = (extra: Record<string, unknown> = {}) => ({
  ticketId: 'ticket-1',
  type: 'TEXT' as const,
  instanceId: 'inst-1',
  direction: 'OUTBOUND' as const,
  content: 'Olá',
  metadata: {},
  ...extra,
});

describe('ponto único de despacho (send-message.ts)', () => {
  it('pré-checa antes de gravar e reserva na fase de despacho; registra o evento só após o transporte', async () => {
    const transport = transportOk();
    await sendMessage('tenant-1', 'user-1', outbound(), { transport } as never);
    expect(m.assertWhatsAppSendAllowed.mock.calls.map(([args]) => (args as { phase: string }).phase)).toEqual(['precheck', 'dispatch']);
    expect(m.assertWhatsAppSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: 'ticket-1', contactId: 'contact-1', instanceId: 'inst-1', content: { text: 'Olá', hasMedia: false } })
    );
    expect(m.recordOutcome).toHaveBeenCalledWith({ decision, messageId: 'message-1' });
    expect(m.recordOutcome.mock.invocationCallOrder[0]!).toBeGreaterThan(transport.sendMessage.mock.invocationCallOrder[0]!);
  });

  it('o despacho reaproveita o contato lido para o telefone (a política não relê a linha)', async () => {
    await sendMessage('tenant-1', 'user-1', outbound(), { transport: transportOk() } as never);
    const [precheck, dispatch] = m.assertWhatsAppSendAllowed.mock.calls.map(([args]) => args as Record<string, unknown>);
    expect(precheck).not.toHaveProperty('contact');
    expect(dispatch).toMatchObject({ phase: 'dispatch', contact: expect.objectContaining({ id: 'contact-1', primaryPhone: '+5511988887777' }) });
    expect(m.prisma.contact.findFirst).toHaveBeenCalledTimes(1);
  });

  it('bloqueio na pré-checagem não cria mensagem nem chama o transporte', async () => {
    m.assertWhatsAppSendAllowed.mockRejectedValueOnce(new OutreachPolicyError('OUTSIDE_CONTACT_HOURS', { nextWindowAt: 'x' }));
    const transport = transportOk();
    await expect(sendMessage('tenant-1', 'user-1', outbound(), { transport } as never)).rejects.toMatchObject({ code: 'OUTSIDE_CONTACT_HOURS' });
    expect(m.storageCreateMessage).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(m.recordOutcome).not.toHaveBeenCalled();
  });

  it('bloqueio na fase de despacho marca FAILED mas não conta para o circuit breaker', async () => {
    m.assertWhatsAppSendAllowed.mockResolvedValueOnce(decision).mockRejectedValueOnce(new OutreachPolicyError('OUTREACH_PACING', { retryAt: 'x' }));
    const transport = transportOk();
    await expect(sendMessage('tenant-1', 'user-1', outbound(), { transport } as never)).rejects.toMatchObject({ code: 'OUTREACH_PACING' });
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(m.recordCircuitFailure).not.toHaveBeenCalled();
    expect(m.storageUpdateMessage).toHaveBeenCalledWith('tenant-1', 'message-1', expect.objectContaining({ status: 'FAILED' }));
  });

  it('eco do provedor (fromMe) e mensagens recebidas nunca passam pela política nem contam como envio', async () => {
    m.storageCreateMessage.mockResolvedValue({ ...message, status: 'SENT', externalId: 'wamid-echo' });
    await sendMessage('tenant-1', undefined, outbound({ externalId: 'wamid-echo' }));
    await sendMessage('tenant-1', undefined, outbound({ direction: 'INBOUND', externalId: 'wamid-in' }));
    expect(m.assertWhatsAppSendAllowed).not.toHaveBeenCalled();
    expect(m.recordOutcome).not.toHaveBeenCalled();
  });

  it('resultado incerto (5xx/timeout) conta como enviado; INVALID_TO vai para recordOutreachSendFailure', async () => {
    const uncertain = { sendMessage: vi.fn(async () => Promise.reject(Object.assign(new Error('boom'), { status: 503 }))) };
    await sendMessage('tenant-1', 'user-1', outbound(), { transport: uncertain } as never);
    expect(m.recordOutcome).toHaveBeenCalledWith({ decision, messageId: 'message-1', uncertain: true });

    const invalid = {
      sendMessage: vi.fn(async () => Promise.reject(new WhatsAppBrokerError('invalid', { code: 'INVALID_RECIPIENT', brokerStatus: 400 } as never))),
    };
    await expect(sendMessage('tenant-1', 'user-1', outbound(), { transport: invalid } as never)).rejects.toBeTruthy();
    expect(m.recordFailure).toHaveBeenCalledWith({ decision, errorCode: 'INVALID_TO' });
    expect(m.recordCircuitFailure).toHaveBeenCalled();
  });

  it('a confirmação de opt-out leva o purpose do servidor para a política', async () => {
    await sendMessage('tenant-1', undefined, outbound(), { transport: transportOk(), outreachPurpose: 'OPT_OUT_CONFIRMATION' } as never);
    expect(m.assertWhatsAppSendAllowed).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'OPT_OUT_CONFIRMATION', phase: 'dispatch' }));
  });
});

describe('sendToContact sem ticket aberto', () => {
  const payload = { type: 'text', content: 'Olá' } as never;

  it('valida a política ANTES de criar o ticket: envio recusado não deixa ticket vazio', async () => {
    m.findTicketsByContact.mockResolvedValue([]);
    m.assertWhatsAppSendAllowed.mockRejectedValueOnce(new OutreachPolicyError('MISSING_LEGAL_BASIS'));
    await expect(
      sendToContact({ tenantId: 'tenant-1', contactId: 'contact-1', instanceId: 'inst-1', payload })
    ).rejects.toMatchObject({ code: 'MISSING_LEGAL_BASIS' });
    expect(m.assertWhatsAppSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: null, contactId: 'contact-1', instanceId: 'inst-1', phase: 'precheck' })
    );
    expect(m.storageCreateTicket).not.toHaveBeenCalled();
  });

  it('sem instância informada falha antes de criar o ticket', async () => {
    m.findTicketsByContact.mockResolvedValue([]);
    await expect(sendToContact({ tenantId: 'tenant-1', contactId: 'contact-1', payload })).rejects.toMatchObject({
      code: 'WHATSAPP_INSTANCE_REQUIRED',
    });
    expect(m.storageCreateTicket).not.toHaveBeenCalled();
    expect(m.assertWhatsAppSendAllowed).not.toHaveBeenCalled();
  });

  it('com ticket aberto não há pré-checagem prospectiva', async () => {
    m.findTicketsByContact.mockResolvedValue([ticket]);
    await sendToContact({ tenantId: 'tenant-1', contactId: 'contact-1', instanceId: 'inst-1', payload }, { transport: transportOk() } as never);
    expect(m.assertWhatsAppSendAllowed.mock.calls.map(([args]) => (args as { ticketId: string }).ticketId)).toEqual(['ticket-1', 'ticket-1']);
  });
});

describe('mediaUrl fora da allowlist (SSRF)', () => {
  const evilImage = { type: 'image', content: '', mediaUrl: 'https://169.254.169.254/latest/meta-data/' } as never;

  it('sendMessage recusa com MEDIA_URL_NOT_ALLOWED antes da política, sem gravar mensagem nem chamar o broker', async () => {
    const transport = transportOk();
    await expect(
      sendMessage('tenant-1', 'user-1', outbound({ type: 'IMAGE', mediaUrl: 'https://evil.example.com/a.png' }), { transport } as never)
    ).rejects.toMatchObject({ code: 'MEDIA_URL_NOT_ALLOWED', details: { reason: 'HOST_NOT_ALLOWED' } });
    expect(m.assertWhatsAppSendAllowed).not.toHaveBeenCalled();
    expect(m.storageCreateMessage).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('sendToContact recusa antes de criar o ticket', async () => {
    m.findTicketsByContact.mockResolvedValue([]);
    await expect(
      sendToContact({ tenantId: 'tenant-1', contactId: 'contact-1', instanceId: 'inst-1', payload: evilImage })
    ).rejects.toMatchObject({ code: 'MEDIA_URL_NOT_ALLOWED', details: { reason: 'PRIVATE_ADDRESS' } });
    expect(m.storageCreateTicket).not.toHaveBeenCalled();
    expect(m.prisma.contact.findFirst).not.toHaveBeenCalled();
  });

  it('URL assinada do storage próprio (anexo do Composer) segue para o broker', async () => {
    vi.stubEnv('S3_ENDPOINT', 'https://abcd.supabase.co/storage/v1/s3');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const transport = transportOk();
    const mediaUrl = 'https://abcd.supabase.co/storage/v1/s3/bucket/whatsapp/t/i/c/m.jpg?X-Amz-Signature=abc';
    await sendMessage('tenant-1', 'user-1', outbound({ type: 'IMAGE', mediaUrl }), { transport } as never);
    expect(transport.sendMessage).toHaveBeenCalledWith('broker-1', expect.objectContaining({ mediaUrl }), expect.anything());
  });
});

describe('recusas de mídia e resultado desconhecido vindos do broker', () => {
  const mediaUrl = 'https://abcd.supabase.co/storage/v1/s3/bucket/whatsapp/t/i/c/m.jpg';
  const sendImage = (transport: unknown) =>
    sendMessage('tenant-1', 'user-1', outbound({ type: 'IMAGE', mediaUrl }), { transport } as never);
  const rejecting = (error: Error) => ({ sendMessage: vi.fn(async () => Promise.reject(error)) });

  beforeEach(() => {
    vi.stubEnv('S3_ENDPOINT', 'https://abcd.supabase.co/storage/v1/s3');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
  });

  it.each([
    ['MEDIA_URL_NOT_ALLOWED', 400, 'PRIVATE_ADDRESS'],
    ['MEDIA_TOO_LARGE', 413, null],
    ['MEDIA_FETCH_FAILED', 424, 'TIMEOUT'],
  ])('%s (%i): FAILED sem nova tentativa, código próprio ao cliente, sem INVALID_TO nem circuit breaker', async (code, status, reason) => {
    const brokerError = new WhatsAppBrokerError(`broker ${code} timeout`, {
      code,
      brokerStatus: status,
      ...(reason ? { details: { reason } } : {}),
    });
    const transport = rejecting(brokerError);
    await expect(sendImage(transport)).rejects.toMatchObject({ status, code, details: { reason, source: 'broker' } });
    expect(transport.sendMessage).toHaveBeenCalledTimes(1);
    expect(m.storageUpdateMessage).toHaveBeenCalledWith('tenant-1', 'message-1', expect.objectContaining({ status: 'FAILED' }));
    expect(m.recordCircuitFailure).not.toHaveBeenCalled();
    // Nunca INVALID_TO: num primeiro contato isso gravaria o número na supressão INVALID_NUMBER.
    expect(m.recordFailure).toHaveBeenCalledWith({ decision, errorCode: code });
    expect(m.recordOutcome).not.toHaveBeenCalled();
  });

  it('502 SEND_OUTCOME_UNKNOWN: resultado incerto — PENDING, sem marcar falha nem reenviar, conta para orçamento/frequência', async () => {
    const transport = rejecting(
      new WhatsAppBrokerError('Resultado do envio desconhecido', { code: 'SEND_OUTCOME_UNKNOWN', brokerStatus: 502 })
    );
    const result = await sendImage(transport);
    expect(result).toMatchObject({ id: 'message-1', status: 'PENDING' });
    expect(transport.sendMessage).toHaveBeenCalledTimes(1);
    expect(m.storageUpdateMessage).not.toHaveBeenCalledWith('tenant-1', 'message-1', expect.objectContaining({ status: 'FAILED' }));
    expect(m.recordOutcome).toHaveBeenCalledWith({ decision, messageId: 'message-1', uncertain: true });
    expect(m.recordFailure).not.toHaveBeenCalled();
  });
});

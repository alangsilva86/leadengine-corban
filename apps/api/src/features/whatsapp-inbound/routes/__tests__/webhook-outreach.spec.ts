import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findInstances: vi.fn(),
  findActiveTenant: vi.fn(),
  messageFindFirst: vi.fn(),
  applyBrokerAck: vi.fn(),
  storageFindMessageByExternalId: vi.fn(),
  handleRestrictedAck: vi.fn(),
  applyInstanceStateSignal: vi.fn(),
}));

vi.mock('../../../../lib/prisma', () => ({
  prisma: {
    whatsAppInstance: { findMany: mocks.findInstances },
    tenant: { findFirst: mocks.findActiveTenant },
    message: { findFirst: mocks.messageFindFirst },
  },
}));
vi.mock('@ticketz/storage', () => ({
  applyBrokerAck: mocks.applyBrokerAck,
  findMessageByExternalId: mocks.storageFindMessageByExternalId,
}));
vi.mock('../../../../services/ticket-service', () => ({ emitMessageUpdatedEvents: vi.fn(async () => undefined) }));
vi.mock('../../services/inbound-queue', () => ({ enqueueInboundWebhookJob: vi.fn() }));
vi.mock('../../../../services/outreach/instance-state', async () => {
  const actual = await vi.importActual<typeof import('../../../../services/outreach/instance-state')>(
    '../../../../services/outreach/instance-state'
  );
  return {
    ...actual,
    handleRestrictedAck: mocks.handleRestrictedAck,
    applyInstanceStateSignal: mocks.applyInstanceStateSignal,
  };
});

import { handleWhatsAppWebhook, verifyWhatsAppWebhookRequest } from '../webhook-controller';
import { asyncHandler } from '../../../../middleware/error-handler';
import { refreshWhatsAppEnv } from '../../../../config/whatsapp';

const ORIGINAL_API_KEY = process.env.WHATSAPP_WEBHOOK_API_KEY;

const buildApp = () => {
  process.env.WHATSAPP_WEBHOOK_API_KEY = 'unit-api-key';
  refreshWhatsAppEnv();
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => ((req as express.Request & { rawBody?: Buffer }).rawBody = buf) }));
  app.post('/webhook', asyncHandler(verifyWhatsAppWebhookRequest), asyncHandler(handleWhatsAppWebhook));
  return app;
};

const send = (body: unknown) => request(buildApp()).post('/webhook').set('x-api-key', 'unit-api-key').send(body);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findInstances.mockResolvedValue([{ id: 'inst-1', brokerId: 'broker-1', tenantId: 'tenant-1' }]);
  mocks.findActiveTenant.mockResolvedValue({ id: 'tenant-1' });
  mocks.storageFindMessageByExternalId.mockResolvedValue({
    id: 'msg-1',
    tenantId: 'tenant-1',
    ticketId: 'ticket-1',
    instanceId: 'inst-1',
    externalId: 'wamid-1',
    metadata: {},
  });
  mocks.applyBrokerAck.mockResolvedValue({ id: 'msg-1', ticketId: 'ticket-1', status: 'FAILED' });
  mocks.handleRestrictedAck.mockResolvedValue({ paused: true, pausedUntil: '2026-11-25T14:00:00.000Z', deduplicated: false });
  mocks.applyInstanceStateSignal.mockResolvedValue({ state: {}, events: [{ type: 'RESTRICTION_DETECTED', code: 'BANNED' }] });
});

afterAll(() => {
  if (ORIGINAL_API_KEY === undefined) delete process.env.WHATSAPP_WEBHOOK_API_KEY;
  else process.env.WHATSAPP_WEBHOOK_API_KEY = ORIGINAL_API_KEY;
  refreshWhatsAppEnv();
});

const ackEvent = (update: Record<string, unknown>) => ({
  event: 'WHATSAPP_MESSAGES_UPDATE',
  instanceId: 'broker-1',
  tenantId: 'tenant-1',
  payload: { raw: { updates: [{ key: { id: 'wamid-1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: true }, update }] } },
});

describe('ack com erro 463', () => {
  it('pausa primeiros contatos da instância resolvida e ainda aplica o status', async () => {
    const response = await send(ackEvent({ status: 'FAILED', error: '463', errorText: 'Your account has been restricted' }));
    expect(response.status).toBe(204);
    expect(mocks.handleRestrictedAck).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      instanceId: 'inst-1',
      messageId: 'msg-1',
      errorText: 'Your account has been restricted',
    });
    expect(mocks.applyBrokerAck).toHaveBeenCalledTimes(1);
  });

  it('aceita o código numérico e pausa mesmo sem achar a mensagem', async () => {
    mocks.storageFindMessageByExternalId.mockResolvedValue(null);
    mocks.messageFindFirst.mockResolvedValue(null);
    const response = await send(ackEvent({ status: 'FAILED', error: 463 }));
    expect(response.status).toBe(204);
    expect(mocks.handleRestrictedAck).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', instanceId: 'inst-1', messageId: null }));
  });

  it('acks comuns não mexem no estado de outreach', async () => {
    await send(ackEvent({ status: 'DELIVERED' }));
    await send(ackEvent({ status: 'FAILED', error: '479' }));
    expect(mocks.handleRestrictedAck).not.toHaveBeenCalled();
  });

  it('falha ao gravar a pausa devolve 503 (o broker reenvia; o handler deduplica)', async () => {
    mocks.handleRestrictedAck.mockRejectedValue(new Error('db down'));
    const response = await send(ackEvent({ status: 'FAILED', error: '463' }));
    expect(response.status).toBe(503);
  });
});

describe('WHATSAPP_INSTANCE_STATE', () => {
  const stateEvent = (payload: Record<string, unknown>) => ({
    event: 'WHATSAPP_INSTANCE_STATE',
    instanceId: 'broker-1',
    tenantId: 'tenant-1',
    payload,
  });

  it('grava o estado na instância resolvida pelo mapeamento (não pelo corpo)', async () => {
    const response = await send(
      stateEvent({
        restrictionActive: false,
        restrictionEndsAt: null,
        restrictionType: null,
        newChatCapStatus: 'SECOND_WARNING',
        newChatQuotaTotal: 100,
        newChatQuotaUsed: 95,
        newChatCycleEndsAt: '2026-11-30T00:00:00.000Z',
        banReasonCode: null,
        banEndsAt: null,
        firstConnectedAt: '2026-10-01T00:00:00.000Z',
        lastError: 'BANNED',
        status: 'disconnected',
        connected: false,
        timestamp: 1764000000000,
      })
    );
    expect(response.status).toBe(204);
    expect(mocks.applyInstanceStateSignal).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      instanceId: 'inst-1',
      source: 'webhook',
      signal: expect.objectContaining({
        newChatCapStatus: 'SECOND_WARNING',
        newChatQuotaUsed: 95,
        lastError: 'BANNED',
        connected: false,
        firstConnectedAt: '2026-10-01T00:00:00.000Z',
      }),
    });
  });

  it('não conta mais como evento não suportado e responde 503 se a gravação falhar', async () => {
    mocks.applyInstanceStateSignal.mockRejectedValue(new Error('db down'));
    const response = await send(stateEvent({ restrictionActive: true }));
    expect(response.status).toBe(503);
  });

  it('ignora payload sem campos conhecidos e rejeita instância de outro tenant', async () => {
    expect((await send(stateEvent({ foo: 'bar' }))).status).toBe(204);
    expect(mocks.applyInstanceStateSignal).not.toHaveBeenCalled();
    mocks.findInstances.mockResolvedValue([]);
    expect((await send(stateEvent({ restrictionActive: true }))).status).toBe(403);
    expect(mocks.applyInstanceStateSignal).not.toHaveBeenCalled();
  });
});

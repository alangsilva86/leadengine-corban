import { createHash } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findInstance: vi.fn(),
  findCredential: vi.fn(),
  findTenant: vi.fn(),
  createCredential: vi.fn(),
  deleteCredential: vi.fn(),
  send: vi.fn(),
  queued: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock('../../lib/prisma', () => ({
  prisma: {
    whatsAppInstance: { findFirst: mocks.findInstance, findUnique: mocks.findInstance },
    tenant: { findUnique: mocks.findTenant },
    whatsAppWebhookCredential: {
      findUnique: mocks.findCredential,
      createMany: mocks.createCredential,
      deleteMany: mocks.deleteCredential,
    },
    // Fila do webhook (services/integrations/whatsapp-webhook/outbox.spec.ts cobre as regras): aqui começa vazia.
    whatsAppWebhookOutbox: {
      findUnique: mocks.queued,
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 0),
      create: mocks.enqueue,
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      groupBy: vi.fn(async () => []),
    },
  },
}));

vi.mock('../../middleware/auth', () => ({
  requireTenant: ((_req, _res, next) => next()) satisfies RequestHandler,
  authMiddleware: ((req, res, next) => {
    const authorization = req.get('Authorization');
    if (authorization === 'Bearer admin' || authorization === 'Bearer agent') {
      req.user = { tenantId: 'tenant-1', role: authorization === 'Bearer admin' ? 'ADMIN' : 'AGENT' } as typeof req.user;
      next();
      return;
    }
    res.sendStatus(401);
  }) satisfies RequestHandler,
}));

vi.mock('../../features/whatsapp-transport', () => ({ getWhatsAppTransport: () => ({ mode: 'http' }) }));
vi.mock('../../services/ticket-service', () => ({
  sendAdHoc: mocks.send,
  rateKeyForInstance: () => 'tenant-1:instance-1',
  resolveInstanceRateLimit: () => ({ limit: 100, windowMs: 1000 }),
}));

import { errorHandler } from '../../middleware/error-handler';
import { OutreachPolicyError } from '../../services/outreach/errors';
import { whatsappWebhookRouter } from '../integrations/whatsapp.webhook';

const app = express();
app.use(express.json());
app.use('/api/integrations/whatsapp/instances', whatsappWebhookRouter);
app.use(errorHandler);

const base = '/api/integrations/whatsapp/instances/instance-1';
const phoneNumber = '5544999991234';
const token = `wa_hook_${'a'.repeat(64)}`;
const tokenHash = createHash('sha256').update(token).digest('hex');
const message = { to: '+5544999994321', text: 'Mensagem de teste', eventId: 'ligacao-123-enviar-whatsapp' };

describe('Webhook de envio por instância', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findInstance.mockResolvedValue({ id: 'instance-1', tenantId: 'tenant-1', phoneNumber, connected: true, webhookCredential: null });
    mocks.createCredential.mockResolvedValue({ count: 1 });
    mocks.findTenant.mockResolvedValue({ id: 'tenant-1' });
    mocks.send.mockResolvedValue({ status: 'PENDING' });
  });

  it('emite token apenas para administrador da instância e persiste somente o hash', async () => {
    const credentialPath = `${base}/webhook-credential`;
    expect((await request(app).post(credentialPath)).status).toBe(401);
    expect((await request(app).post(credentialPath).set('Authorization', 'Bearer agent')).status).toBe(403);

    const issued = await request(app).post(credentialPath).set('Authorization', 'Bearer admin');
    expect(issued.status).toBe(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    expect(issued.body.data.token).toMatch(/^wa_hook_[0-9a-f]{64}$/);
    expect(mocks.findInstance).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'instance-1', tenantId: 'tenant-1' } }));
    expect(mocks.createCredential).toHaveBeenCalledWith({
      data: {
        id: issued.body.data.id,
        instanceId: 'instance-1',
        phoneNumber,
        tokenHash: createHash('sha256').update(issued.body.data.token).digest('hex'),
      },
      skipDuplicates: true,
    });
    mocks.createCredential.mockResolvedValueOnce({ count: 0 });
    expect((await request(app).post(credentialPath).set('Authorization', 'Bearer admin')).status).toBe(409);
    mocks.findInstance.mockResolvedValueOnce(null);
    expect((await request(app).post(credentialPath).set('Authorization', 'Bearer admin')).status).toBe(404);
  });

  it('revoga somente a credencial selecionada sem expor o token no painel', async () => {
    const credentialPath = `${base}/webhook-credential`;
    mocks.findInstance.mockResolvedValue({ id: 'instance-1', connected: true, phoneNumber, webhookCredential: { id: 'current', phoneNumber } });
    const status = await request(app).get(credentialPath).set('Authorization', 'Bearer admin');
    expect(status.body.data.credential).toEqual({ id: 'current', numberChanged: false });
    expect(status.body.data.queue).toEqual({ pending: 0, sent: 0, failed: 0, expired: 0, nextAttemptAt: null, reasons: [] });

    expect((await request(app).delete(`${credentialPath}/current`).set('Authorization', 'Bearer admin')).status).toBe(204);
    expect(mocks.deleteCredential).toHaveBeenCalledWith({ where: { id: 'current', instanceId: 'instance-1', instance: { tenantId: 'tenant-1' } } });
  });

  it('autentica pelo token da instância e reaproveita a chave de envio ao repetir o evento', async () => {
    mocks.findCredential.mockImplementation(async ({ where }) => (
      where.instanceId === 'instance-1' && where.tokenHash === tokenHash
        ? { id: 'credential-1', phoneNumber, instance: { tenantId: 'tenant-1' } }
        : null
    ));

    const deliver = (body = message) => request(app).post(`${base}/webhook`)
      .set('Authorization', `Bearer ${token}`).set('x-tenant-id', 'other-tenant').send(body);
    expect((await deliver()).status).toBe(202);
    expect((await deliver()).status).toBe(202);
    expect((await deliver({ ...message, eventId: 'nova-ligacao' })).status).toBe(202);
    const [first, repeat, next] = mocks.send.mock.calls.map(([payload]) => payload);
    expect(first).toMatchObject({ instanceId: 'instance-1', tenantId: 'tenant-1', to: message.to });
    expect(mocks.send.mock.calls[0]?.[1]).toMatchObject({
      kitvoxAuthorization: { credentialId: 'credential-1', phone: message.to, eventKey: first.idempotencyKey },
    });
    expect(first.idempotencyKey).toBe(repeat.idempotencyKey);
    expect(first.idempotencyKey).not.toBe(next.idempotencyKey);

    expect((await request(app).post(`${base}/webhook`).send(message)).status).toBe(401);
    expect((await request(app).post(`${base.replace('instance-1', 'instance-2')}/webhook`)
      .set('Authorization', `Bearer ${token}`).send(message)).status).toBe(401);
    mocks.findTenant.mockResolvedValueOnce(null);
    expect((await deliver()).status).toBe(401);
    expect(mocks.findTenant).toHaveBeenCalledWith({ where: { id: 'tenant-1', isActive: true }, select: { id: true } });
    mocks.findInstance.mockResolvedValueOnce({ id: 'instance-1', tenantId: 'tenant-1', phoneNumber: '5544999999999', connected: true });
    expect((await deliver()).body.error.code).toBe('WEBHOOK_NUMBER_CHANGED');
    expect(mocks.send).toHaveBeenCalledTimes(3);
  });

  it('guarda a mensagem que o ritmo do número recusa e devolve 202; recusa definitiva continua sendo erro', async () => {
    mocks.findCredential.mockResolvedValue({ id: 'credential-1', phoneNumber, instance: { tenantId: 'tenant-1' } });
    const deliver = (body: Record<string, unknown> = message) => request(app).post(`${base}/webhook`).set('Authorization', `Bearer ${token}`).send(body);

    mocks.send.mockRejectedValueOnce(new OutreachPolicyError('OUTREACH_PACING', { retryAt: new Date(Date.now() + 60_000).toISOString() }));
    const queued = await deliver({ ...message, priority: 'high' });
    expect(queued.status).toBe(202);
    expect(queued.body.data).toMatchObject({ queued: true, status: 'PENDING' });
    expect(mocks.enqueue).toHaveBeenCalledWith({
      data: expect.objectContaining({ instanceId: 'instance-1', credentialId: 'credential-1', to: message.to, text: message.text, priority: 2 }),
    });

    // A URA repetiu o disparo de um evento que já está na fila: nada é enviado de novo.
    mocks.queued.mockResolvedValueOnce({ status: 'PENDING', nextAttemptAt: new Date(Date.now() + 60_000) });
    const repeat = await deliver();
    expect(repeat.status).toBe(202);
    expect(repeat.body.data).toMatchObject({ queued: true, status: 'PENDING' });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    mocks.send.mockRejectedValueOnce(new OutreachPolicyError('FIRST_MESSAGE_NONCOMPLIANT', { missing: ['COMPANY_NAME'] }));
    const refused = await deliver();
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: 'FIRST_MESSAGE_NONCOMPLIANT', details: { missing: ['COMPANY_NAME'] } });
    // A recusa não fica esperando: só o desfecho é registrado, sem o texto, para a tela da integração.
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
    expect(mocks.enqueue).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ status: 'FAILED', lastErrorCode: 'FIRST_MESSAGE_NONCOMPLIANT', text: '' }),
    });

    expect((await deliver({ ...message, priority: 'urgente' })).status).toBe(400);
  });
});

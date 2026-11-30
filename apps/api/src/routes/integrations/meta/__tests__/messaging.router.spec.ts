import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  findTicketById: vi.fn(),
  findIdentity: vi.fn(),
}));

vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../lib/prisma', () => ({ prisma: { contactSocialIdentity: { findUnique: m.findIdentity } } }));
vi.mock('@ticketz/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ticketz/storage')>()),
  findTicketById: m.findTicketById,
}));

import { metaRouter } from '../index';

const HOUR = 60 * 60 * 1000;
const meta = { channel: 'MESSENGER', assetId: 'asset-1', assetExternalId: 'page-1', pageId: 'page-1', scopedId: 'psid-1' };

const buildApp = (role: string) => {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { user: Record<string, unknown> }).user = { id: 'user-1', tenantId: 'tenant-1', role, isActive: true };
    next();
  });
  app.use('/api/integrations/meta', metaRouter);
  return app;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('META_APP_ID', 'app');
  vi.stubEnv('META_APP_SECRET', 'secret');
  m.findTicketById.mockResolvedValue({ id: 'ticket-1', tenantId: 'tenant-1', channel: 'MESSENGER', metadata: { meta } });
  m.findIdentity.mockResolvedValue({ lastInboundAt: new Date(Date.now() - HOUR), referral: null, referralAt: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/integrations/meta/tickets/:ticketId/window', () => {
  it.each(['AGENT', 'SUPERVISOR', 'ADMIN'])('%s lê a janela da conversa do próprio tenant', async (role) => {
    const res = await request(buildApp(role)).get('/api/integrations/meta/tickets/ticket-1/window');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ channel: 'MESSENGER', state: 'OPEN', standardWindowHours: 24, canSend: true, reason: null });
    expect(m.findTicketById).toHaveBeenCalledWith('tenant-1', 'ticket-1');
    expect(m.findIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ where: { channel_assetExternalId_scopedId: { channel: 'MESSENGER', assetExternalId: 'page-1', scopedId: 'psid-1' } } })
    );
  });

  it('janela fechada traz o motivo pronto', async () => {
    m.findIdentity.mockResolvedValueOnce({ lastInboundAt: new Date(Date.now() - 48 * HOUR), referral: null, referralAt: null });
    const res = await request(buildApp('AGENT')).get('/api/integrations/meta/tickets/ticket-1/window');
    expect(res.body.data).toMatchObject({ state: 'CLOSED', canSend: false, humanAgentUntil: null });
    expect(res.body.data.reason).toContain('janela de resposta desta conversa fechou');
  });

  it('ticket de outro tenant/inexistente: 404; ticket do WhatsApp: 400', async () => {
    m.findTicketById.mockResolvedValueOnce(null);
    expect((await request(buildApp('AGENT')).get('/api/integrations/meta/tickets/x/window')).status).toBe(404);
    m.findTicketById.mockResolvedValueOnce({ id: 'ticket-wa', channel: 'WHATSAPP', metadata: {} });
    expect((await request(buildApp('AGENT')).get('/api/integrations/meta/tickets/ticket-wa/window')).status).toBe(400);
  });
});

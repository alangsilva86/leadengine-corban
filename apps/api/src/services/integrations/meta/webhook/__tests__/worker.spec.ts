import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  prisma: {
    $queryRaw: vi.fn(),
    metaWebhookEvent: { updateMany: vi.fn(async () => ({ count: 1 })), deleteMany: vi.fn(async () => ({ count: 0 })) },
    metaAsset: { update: vi.fn(async () => ({})) },
  },
  findAssetByExternalId: vi.fn(),
  handleLeadgen: vi.fn(async () => undefined),
  processMessaging: vi.fn(async () => 'processed'),
}));

vi.mock('../../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../../lib/prisma', () => ({ prisma: m.prisma }));
vi.mock('../../connection', () => ({ findAssetByExternalId: m.findAssetByExternalId }));
vi.mock('../../leads', () => ({ handleLeadgenWebhookEvent: m.handleLeadgen }));
vi.mock('../../messaging/inbound', () => ({ processMetaMessagingEvent: m.processMessaging }));

import { META_WEBHOOK_MAX_ATTEMPTS, processMetaWebhookEvents, sanitizeMetaError } from '../worker';

const asset = { id: 'asset-1', tenantId: 'tenant-1', kind: 'FACEBOOK_PAGE', externalId: 'page-1', pageId: 'page-1', messagingEnabled: true };

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'evt-1',
  eventKey: 'k',
  object: 'page',
  field: 'messaging',
  assetId: 'page-1',
  tenantId: null,
  occurredAt: new Date('2026-11-30T10:00:00Z'),
  attempts: 1,
  payload: {
    object: 'page',
    field: 'messaging',
    entryId: 'page-1',
    entryTime: null,
    threadKey: 'psid-1',
    event: { sender: { id: 'psid-1' }, recipient: { id: 'page-1' }, message: { mid: 'm1', text: 'oi' } },
  },
  ...overrides,
});

const updateData = () => (m.prisma.metaWebhookEvent.updateMany.mock.calls[0] as unknown as [{ where: unknown; data: Record<string, unknown> }])[0];

beforeEach(() => {
  vi.clearAllMocks();
  m.findAssetByExternalId.mockResolvedValue(asset);
  m.processMessaging.mockResolvedValue('processed');
});

describe('processMetaWebhookEvents', () => {
  it('reivindica com lease (SKIP LOCKED + ordem por conversa) e conclui o evento de mensagens', async () => {
    m.prisma.$queryRaw.mockResolvedValueOnce([row()]).mockResolvedValueOnce([]);
    await expect(processMetaWebhookEvents()).resolves.toBe(1);

    const sql = (m.prisma.$queryRaw.mock.calls[0]![0] as TemplateStringsArray).join('?');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain(`->>'threadKey'`);
    expect(sql).toContain('ORDER BY e."occurredAt"');

    expect(m.findAssetByExternalId).toHaveBeenCalledWith('FACEBOOK_PAGE', 'page-1');
    expect(m.prisma.metaAsset.update).toHaveBeenCalledWith({ where: { id: 'asset-1' }, data: { lastEventAt: expect.any(Date) } });
    expect(m.processMessaging).toHaveBeenCalledWith(expect.objectContaining({ asset, occurredAt: expect.any(Date) }));
    expect(updateData()).toMatchObject({ where: { id: 'evt-1', attempts: 1 }, data: { completedAt: expect.any(Date), tenantId: 'tenant-1', lastError: null } });
  });

  it('instagram resolve o ativo INSTAGRAM_ACCOUNT', async () => {
    m.prisma.$queryRaw.mockResolvedValueOnce([row({ object: 'instagram', assetId: 'ig-1' })]).mockResolvedValueOnce([]);
    await processMetaWebhookEvents();
    expect(m.findAssetByExternalId).toHaveBeenCalledWith('INSTAGRAM_ACCOUNT', 'ig-1');
  });

  it('ativo desconhecido: concluído e ignorado', async () => {
    m.findAssetByExternalId.mockResolvedValueOnce(null);
    m.prisma.$queryRaw.mockResolvedValueOnce([row()]).mockResolvedValueOnce([]);
    await processMetaWebhookEvents();
    expect(m.processMessaging).not.toHaveBeenCalled();
    expect(updateData().data).toMatchObject({ completedAt: expect.any(Date), tenantId: null });
  });

  it('leadgen vai para o módulo de Lead Ads', async () => {
    m.prisma.$queryRaw
      .mockResolvedValueOnce([
        row({
          field: 'leadgen',
          payload: {
            object: 'page',
            field: 'leadgen',
            entryId: 'page-1',
            entryTime: null,
            threadKey: null,
            event: { leadgen_id: 'lg-1', form_id: 'f-1', page_id: 'page-1', ad_id: 'ad-1', adgroup_id: 'ag-1', created_time: 1764500003 },
          },
        }),
      ])
      .mockResolvedValueOnce([]);
    await processMetaWebhookEvents();
    expect(m.handleLeadgen).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      pageId: 'page-1',
      leadgenId: 'lg-1',
      formId: 'f-1',
      adId: 'ad-1',
      adgroupId: 'ag-1',
      createdTime: 1764500003,
    });
  });

  it('standby só fica registrado; mensagens desligadas no ativo são ignoradas', async () => {
    m.prisma.$queryRaw.mockResolvedValueOnce([row({ field: 'standby' })]).mockResolvedValueOnce([]);
    await processMetaWebhookEvents();
    expect(m.processMessaging).not.toHaveBeenCalled();

    vi.clearAllMocks();
    m.findAssetByExternalId.mockResolvedValue({ ...asset, messagingEnabled: false });
    m.prisma.$queryRaw.mockResolvedValueOnce([row()]).mockResolvedValueOnce([]);
    await processMetaWebhookEvents();
    expect(m.processMessaging).not.toHaveBeenCalled();
    expect(updateData().data).toMatchObject({ completedAt: expect.any(Date) });
  });

  it('falha: agenda nova tentativa com backoff exponencial e guarda o erro sem segredo', async () => {
    m.processMessaging.mockRejectedValueOnce(new Error('falhou com access_token=EAAsecret123 na chamada'));
    m.prisma.$queryRaw.mockResolvedValueOnce([row({ attempts: 3 })]).mockResolvedValueOnce([]);
    const before = Date.now();
    await processMetaWebhookEvents();
    const { data } = updateData();
    expect(data['failedAt']).toBeNull();
    expect(data['completedAt']).toBeUndefined();
    const delay = (data['nextAttemptAt'] as Date).getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(20_000 - 50);
    expect(delay).toBeLessThan(21_000);
    expect(data['lastError']).toContain('access_token=***');
    expect(data['lastError']).not.toContain('EAAsecret123');
  });

  it(`esgota na tentativa ${META_WEBHOOK_MAX_ATTEMPTS}: failedAt`, async () => {
    m.processMessaging.mockRejectedValueOnce(new Error('boom'));
    m.prisma.$queryRaw.mockResolvedValueOnce([row({ attempts: META_WEBHOOK_MAX_ATTEMPTS })]).mockResolvedValueOnce([]);
    await processMetaWebhookEvents();
    expect(updateData().data).toMatchObject({ failedAt: expect.any(Date), lastError: 'Error: boom' });
  });

  it('para quando não há evento', async () => {
    m.prisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(processMetaWebhookEvents()).resolves.toBe(0);
  });
});

describe('sanitizeMetaError', () => {
  it('mascara tokens e limita o tamanho', () => {
    expect(sanitizeMetaError(new Error('x'.repeat(900))).length).toBe(500);
    expect(sanitizeMetaError('token EAABBBCCCDDDEEEFFFGGGHHHIII vazou')).toBe('token *** vazou');
  });
});

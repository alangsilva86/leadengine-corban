import express, { type Request } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ticket } from '../../types/tickets';

const {
  queueFindFirstMock,
  queueUpsertMock,
  contactFindUniqueMock,
  contactUpdateMock,
  contactCreateMock,
  whatsAppInstanceFindUniqueMock,
  ticketFindUniqueMock,
  messageFindFirstMock,
  userDeleteManyMock,
  userUpsertMock,
  tenantFindUniqueMock,
  restoreMvpBypassEnv,
} = vi.hoisted(() => {
  const originalMvpBypass = process.env.MVP_AUTH_BYPASS;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.MVP_AUTH_BYPASS = 'true';
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://example.com/mock-db';

  return {
    queueFindFirstMock: vi.fn(),
    queueUpsertMock: vi.fn(),
    contactFindUniqueMock: vi.fn(),
    contactUpdateMock: vi.fn(),
    contactCreateMock: vi.fn(),
    whatsAppInstanceFindUniqueMock: vi.fn(),
    ticketFindUniqueMock: vi.fn(),
    messageFindFirstMock: vi.fn(),
    userDeleteManyMock: vi.fn(),
    userUpsertMock: vi.fn(),
    tenantFindUniqueMock: vi.fn(async () => null as unknown),
    restoreMvpBypassEnv: () => {
      if (originalMvpBypass === undefined) {
        delete process.env.MVP_AUTH_BYPASS;
      } else {
        process.env.MVP_AUTH_BYPASS = originalMvpBypass;
      }
      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }
    },
  };
});

vi.mock('@ticketz/storage', () => import('../../test-utils/storage-mock'));

vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<typeof import('../../middleware/auth')>(
    '../../middleware/auth'
  );
  return {
    ...actual,
    requireTenant: (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});

const { MockDatabaseDisabledError } = vi.hoisted(() => ({
  MockDatabaseDisabledError: class MockDatabaseDisabledError extends Error {
    public code = 'DATABASE_DISABLED';

    constructor(message?: string) {
      super(message ?? 'Database disabled');
      this.name = 'DatabaseDisabledError';
    }
  },
}));

vi.mock('../../lib/prisma', () => ({
  prisma: {
    queue: {
      findFirst: (...args: unknown[]) => queueFindFirstMock(...args),
      upsert: (...args: unknown[]) => queueUpsertMock(...args),
    },
    // Piloto Corban (adae3c03): contato e instância são lidos com findFirst escopado por tenant e o envio
    // exige uma mensagem INBOUND na janela de atendimento de 24h (whatsapp-policy).
    contact: {
      findUnique: (...args: unknown[]) => contactFindUniqueMock(...args),
      findFirst: async (args: { where: { id: string; tenantId?: string } }) => {
        const contact = await contactFindUniqueMock({ where: { id: args.where.id } });
        return contact && (!args.where.tenantId || contact.tenantId === args.where.tenantId) ? contact : null;
      },
      update: (...args: unknown[]) => contactUpdateMock(...args),
      create: (...args: unknown[]) => contactCreateMock(...args),
    },
    contactPhone: {
      updateMany: async () => ({ count: 0 }),
      upsert: async (args: { create: Record<string, unknown> }) => ({ id: 'contact-phone-1', ...args.create }),
    },
    whatsAppInstance: {
      findUnique: (...args: unknown[]) => whatsAppInstanceFindUniqueMock(...args),
      findFirst: async (args: { where: { id: string; tenantId?: string } }) => {
        const instance = await whatsAppInstanceFindUniqueMock({ where: { id: args.where.id } });
        return instance && (!args.where.tenantId || instance.tenantId === args.where.tenantId) ? instance : null;
      },
    },
    ticket: {
      findUnique: (...args: unknown[]) => ticketFindUniqueMock(...args),
    },
    message: {
      findFirst: (...args: unknown[]) => messageFindFirstMock(...args),
    },
    user: {
      deleteMany: (...args: unknown[]) => userDeleteManyMock(...args),
      upsert: (...args: unknown[]) => userUpsertMock(...args),
    },
    // Política de outreach (services/outreach): supressão sempre consultada; settings do tenant por teste.
    tenant: { findUnique: (...args: unknown[]) => tenantFindUniqueMock(...args) },
    suppressionEntry: { findMany: async () => [] },
    outreachEvent: { create: async () => ({}), findMany: async () => [], count: async () => 0, findFirst: async () => null },
    // Vencimento do contato vindo do Margens (integrations/margens/contact-expiry.ts), consultado antes de todo envio
    // iniciado pela empresa: nenhum contato destes testes tem vínculo do Margens, então não há nada vencido.
    contactVinculo: { findMany: async () => [] },
  },
  isDatabaseEnabled: true,
  DatabaseDisabledError: MockDatabaseDisabledError,
}));

vi.hoisted(() => {
  (globalThis as Record<string, unknown>).emitMessageCreatedEvents = vi.fn();
  (globalThis as Record<string, unknown>).resolveDispatchInstanceId = vi.fn(async () => ({
    dispatchInstanceId: 'broker-1',
    brokerId: 'broker-1',
  }));
  return {};
});

import { ticketMessagesRouter } from '../messages.ticket';
import { contactMessagesRouter } from '../messages.contact';
import { whatsappMessagesRouter } from '../integrations/whatsapp.messages';
import { errorHandler } from '../../middleware/error-handler';
import { registerSocketServer, type SocketServerAdapter } from '../../lib/socket-registry';
import { resetMetrics, renderMetrics } from '../../lib/metrics';
import { resetTicketStore, createTicket, listMessages } from '@ticketz/storage';
import { resetRateLimit } from '../../utils/rate-limit';
import type { WhatsAppTransport } from '../../features/whatsapp-transport';
import * as transportModule from '../../features/whatsapp-transport';
import { resetCircuitBreaker } from '../../utils/circuit-breaker';
import { whatsappBrokerClient, WhatsAppBrokerError } from '../../services/whatsapp-broker-client';

class MockSocketServer {
  public events: Array<{ room: string; event: string; payload: unknown }> = [];

  to(room: string) {
    return {
      emit: (event: string, payload: unknown) => {
        this.events.push({ room, event, payload });
      },
    };
  }
}

type MockUser = {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  role: string;
  isActive: boolean;
  permissions: string[];
};

/**
 * Envio sem ticket aberto (contato/ad-hoc) é iniciado pela empresa: liga o outreach do tenant e fixa o relógio numa
 * terça às 11:00 de São Paulo (dentro do horário de contato). O mock de message.findFirst devolve um INBOUND, então
 * é um reengajamento (sem consentimento/conteúdo/orçamento).
 */
const enableOutreachOnWeekday = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-24T14:00:00.000Z'));
  tenantFindUniqueMock.mockResolvedValue({
    settings: { outreach: { enabled: true, identity: { companyName: 'ACME', cnpj: '00.000.000/0001-00', partnerBank: 'Banco X' } } },
  });
};

const buildApp = (overrides: Partial<MockUser> = {}) => {
  const app = express();
  app.use(express.json());
  app.use(((req, _res, next) => {
    const baseUser: MockUser = {
      id: 'operator-1',
      tenantId: 'tenant-123',
      email: 'agent@example.com',
      name: 'Agent Smith',
      role: 'AGENT',
      isActive: true,
      permissions: ['tickets:write'],
    };

    (req as Request).user = { ...baseUser, ...overrides };
    next();
  }) as express.RequestHandler);

  app.use('/api', ticketMessagesRouter);
  app.use('/api', contactMessagesRouter);
  app.use('/api', whatsappMessagesRouter);
  app.use(errorHandler);
  return app;
};

const RATE_KEY = 'whatsapp:tenant-123:instance-001';

type MockContact = {
  id: string;
  tenantId: string;
  name: string;
  primaryPhone: string | null;
  phone: string | null;
  email: string | null;
  document: string | null;
  avatar: string | null;
  tags: string[];
  customFields: Record<string, unknown>;
  lastInteractionAt: Date;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const contacts = new Map<string, MockContact>();
const tickets = new Map<string, Ticket>();

const listPersistedMessages = async (ticketId: string) =>
  (await listMessages('tenant-123', { ticketId }, { page: 1, limit: 50 })).items;

// 7809605f: falhas 4xx do broker deixaram de virar 202/FAILED; a mensagem é persistida como FAILED (com o
// erro canônico em metadata.broker.normalizedError). A rota de envio responde com o código normalizado que o web
// entende (BROKER_TIMEOUT, INSTANCE_NOT_CONNECTED, …) e preserva o código cru do broker em details.brokerCode.
const expectBrokerFailure = async (
  response: { status: number; body: Record<string, any> },
  ticketId: string,
  expected: { status: number; brokerCode: string; requestId: string; canonicalCode: string }
) => {
  expect(response.status).toBe(expected.status);
  expect(response.body).toMatchObject({
    success: false,
    error: {
      code: expected.canonicalCode,
      details: { brokerCode: expected.brokerCode, brokerStatus: expected.status, requestId: expected.requestId },
    },
  });

  const [persisted] = await listPersistedMessages(ticketId);
  expect(persisted).toMatchObject({
    status: 'FAILED',
    metadata: {
      broker: {
        error: { code: expected.canonicalCode, status: expected.status, requestId: expected.requestId },
        normalizedError: expect.objectContaining({ code: expected.canonicalCode }),
      },
    },
  });
};

afterAll(() => {
  restoreMvpBypassEnv();
});

describe('Outbound message routes', () => {
  let socket: MockSocketServer;
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let transportMock: WhatsAppTransport;
  let getTransportSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    queueFindFirstMock.mockResolvedValue({
      id: 'queue-1',
      tenantId: 'tenant-123',
      name: 'Default',
      orderIndex: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    queueUpsertMock.mockResolvedValue({
      id: 'queue-1',
      tenantId: 'tenant-123',
      name: 'Default',
      orderIndex: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    userDeleteManyMock.mockResolvedValue({ count: 0 });
    userUpsertMock.mockResolvedValue({
      id: 'operator-1',
      tenantId: 'tenant-123',
      email: 'agent@example.com',
      name: 'Agent Smith',
      role: 'AGENT',
      isActive: true,
      passwordHash: 'hash',
      settings: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    contacts.clear();
    tickets.clear();

    ticketFindUniqueMock.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      const { where } = args;
      if (where && 'id' in where && typeof where.id === 'string') {
        return tickets.get(where.id) ?? null;
      }
      return null;
    });

    const baseContact: MockContact = {
      id: 'contact-123',
      tenantId: 'tenant-123',
      name: 'John Doe',
      primaryPhone: '+554499999999',
      phone: '+554499999999',
      email: null,
      document: null,
      avatar: null,
      tags: [],
      customFields: {},
      lastInteractionAt: new Date(),
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    contacts.set(baseContact.id, baseContact);

    contactFindUniqueMock.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      const { where } = args;

      if (where && 'id' in where && typeof where.id === 'string') {
        return contacts.get(where.id) ?? null;
      }

      if (where && 'tenantId_primaryPhone' in where) {
        const { tenantId, primaryPhone } = where.tenantId_primaryPhone as { tenantId: string; primaryPhone: string };
        for (const contact of contacts.values()) {
          if (contact.tenantId === tenantId && contact.primaryPhone === primaryPhone) {
            return contact;
          }
        }
        return null;
      }

      return null;
    });

    contactUpdateMock.mockImplementation(async (args: { where: { id: string }; data: Partial<MockContact> }) => {
      const existing = contacts.get(args.where.id);
      if (!existing) {
        throw new Error(`Contact ${args.where.id} not found`);
      }

      const updated: MockContact = {
        ...existing,
        ...args.data,
        updatedAt: new Date(),
      };
      contacts.set(updated.id, updated);
      return updated;
    });

    contactCreateMock.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      const data = args.data;
      const id = (data.id as string) ?? `contact-${contacts.size + 1}`;
      const created: MockContact = {
        id,
        tenantId: data.tenantId as string,
        name: (data.name as string) ?? 'Novo Contato',
        primaryPhone: ((data as { primaryPhone?: string }).primaryPhone as string | undefined) ??
          ((data as { phone?: string }).phone as string | undefined) ??
          null,
        phone: (data.phone as string) ?? null,
        email: (data.email as string) ?? null,
        document: (data.document as string) ?? null,
        avatar: (data.avatar as string) ?? null,
        tags: (data.tags as string[]) ?? [],
        customFields: (data.customFields as Record<string, unknown>) ?? {},
        lastInteractionAt: (data.lastInteractionAt as Date) ?? new Date(),
        notes: (data.notes as string) ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      contacts.set(created.id, created);
      return created;
    });

    whatsAppInstanceFindUniqueMock.mockResolvedValue({
      id: 'instance-001',
      tenantId: 'tenant-123',
      name: 'Test instance',
      brokerId: 'broker-1',
      status: 'connected',
      connected: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    messageFindFirstMock.mockResolvedValue({ id: 'inbound-within-window' });

    socket = new MockSocketServer();
    registerSocketServer(socket as unknown as SocketServerAdapter);

    await resetTicketStore();
    resetMetrics();
    resetRateLimit(RATE_KEY);
    resetCircuitBreaker();

    let counter = 0;
    sendMessageMock = vi
      .fn(async (_instanceId: string, payload: unknown) => {
        counter += 1;
        return {
          externalId: `wamid-${counter.toString().padStart(3, '0')}`,
          status: 'SENT',
          timestamp: new Date().toISOString(),
          raw: { payload },
        };
      })
      .mockName('sendMessage');

    transportMock = {
      mode: 'http',
      sendMessage: sendMessageMock as unknown as WhatsAppTransport['sendMessage'],
      checkRecipient: vi
        .fn(async () => ({}))
        .mockName('checkRecipient') as unknown as WhatsAppTransport['checkRecipient'],
      getGroups: vi
        .fn(async () => ({}))
        .mockName('getGroups') as unknown as WhatsAppTransport['getGroups'],
      createPoll: vi
        .fn(async () => ({
          id: 'poll-mock',
          status: 'sent',
          ack: null,
          rate: null,
          raw: null,
        }))
        .mockName('createPoll') as unknown as WhatsAppTransport['createPoll'],
    };

    getTransportSpy = vi
      .spyOn(transportModule, 'getWhatsAppTransport')
      .mockReturnValue(transportMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    tenantFindUniqueMock.mockReset();
    tenantFindUniqueMock.mockResolvedValue(null);
    registerSocketServer(null);
    getTransportSpy.mockRestore();
    sendMessageMock.mockReset();
    transportMock.checkRecipient.mockReset();
    transportMock.getGroups.mockReset();
    transportMock.createPoll.mockReset();
    queueFindFirstMock.mockReset();
    queueUpsertMock.mockReset();
    contactFindUniqueMock.mockReset();
    contactUpdateMock.mockReset();
    contactCreateMock.mockReset();
    whatsAppInstanceFindUniqueMock.mockReset();
    ticketFindUniqueMock.mockReset();
    messageFindFirstMock.mockReset();
    userDeleteManyMock.mockReset();
    userUpsertMock.mockReset();
  });

  it('sends outbound message on ticket and emits realtime events', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'test-ticket-send')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Olá! Teste via ticket',
        },
        idempotencyKey: 'test-ticket-send',
      });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      queued: true,
      ticketId: ticket.id,
      status: 'SENT',
      error: null,
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith(
      'broker-1',
      expect.objectContaining({
        to: '+554499999999',
        type: 'TEXT',
      }),
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    );
    const [, payloadArg] = sendMessageMock.mock.calls[0] ?? [];
    expect(payloadArg).toMatchObject({
      content: 'Olá! Teste via ticket',
    });
    // previewUrl só é repassado ao broker quando o cliente o informa (send-message.ts).
    expect(payloadArg).not.toHaveProperty('previewUrl');
    expect(payloadArg.metadata).toMatchObject({
      idempotencyKey: 'test-ticket-send',
      outboundIntentHash: expect.any(String),
      whatsapp: { instanceId: 'instance-001' },
    });
    expect(payloadArg.metadata).not.toHaveProperty('transport');
    expect(payloadArg.metadata).not.toHaveProperty('transportMode');

    const createdEvent = socket.events.find(
      (event) => event.event === 'message:created' && event.room.startsWith('tenant:')
    );
    expect(createdEvent).toBeDefined();
    expect((createdEvent?.payload as { status?: string })?.status).toBe('PENDING');

    const updatedEvent = socket.events.find(
      (event) => event.event === 'message:updated' && event.room.startsWith('tenant:')
    );
    expect(updatedEvent).toBeDefined();
    expect((updatedEvent?.payload as { status?: string })?.status).toBe('SENT');

    const metricsSnapshot = await renderMetrics();
    expect(metricsSnapshot).toContain(
      'whatsapp_outbound_total{instanceId="instance-001",origin="ticket-service",status="SENT",tenantId="tenant-123"} 1'
    );
    expect(metricsSnapshot).not.toContain('transport=');
  });

  it('prevents sending messages to tickets from another tenant', async () => {
    const foreignContact: MockContact = {
      id: 'contact-foreign',
      tenantId: 'tenant-foreign',
      name: 'Foreign Contact',
      primaryPhone: '+5544988887777',
      phone: '+5544988887777',
      email: null,
      document: null,
      avatar: null,
      tags: [],
      customFields: {},
      lastInteractionAt: new Date(),
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    contacts.set(foreignContact.id, foreignContact);

    const ticket = await createTicket({
      tenantId: 'tenant-foreign',
      contactId: foreignContact.id,
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'foreign-ticket')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem não autorizada',
        },
        idempotencyKey: 'foreign-ticket',
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'TICKET_NOT_FOUND',
        requestId: null,
      },
    });
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('returns a descriptive error when the ticket has no default WhatsApp instance', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: {},
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'missing-instance')
      .send({
        payload: {
          type: 'text',
          text: 'Sem instância configurada',
        },
        idempotencyKey: 'missing-instance',
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'WHATSAPP_INSTANCE_REQUIRED',
      },
    });
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('rejects ticket sends without Idempotency-Key header', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem sem cabeçalho',
        },
        idempotencyKey: 'no-header',
      });

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('rejects ticket sends when idempotency key header mismatches body', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'header-key')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem com chave divergente',
        },
        idempotencyKey: 'body-key',
      });

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('IDEMPOTENCY_KEY_MISMATCH');
  });

  it('surfaces detailed broker error information when dispatch fails', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    sendMessageMock.mockRejectedValueOnce(
      new WhatsAppBrokerError('Request timed out', 'REQUEST_TIMEOUT', 408, 'req-123')
    );

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'broker-fail-1')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem que falhará',
        },
        idempotencyKey: 'broker-fail-1',
      });

    await expectBrokerFailure(response, ticket.id, {
      status: 408,
      brokerCode: 'REQUEST_TIMEOUT',
      requestId: 'req-123',
      canonicalCode: 'BROKER_TIMEOUT',
    });
  });

  it('normalizes broker disconnection errors into INSTANCE_NOT_CONNECTED', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    sendMessageMock.mockRejectedValueOnce(
      new WhatsAppBrokerError('Session disconnected', 'SESSION_NOT_CONNECTED', 409, 'req-409')
    );

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'instance-down')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem que falhará',
        },
        idempotencyKey: 'instance-down',
      });

    await expectBrokerFailure(response, ticket.id, {
      status: 409,
      brokerCode: 'SESSION_NOT_CONNECTED',
      requestId: 'req-409',
      canonicalCode: 'INSTANCE_NOT_CONNECTED',
    });
  });

  it('normalizes invalid recipient responses into INVALID_TO', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    sendMessageMock.mockRejectedValueOnce(
      new WhatsAppBrokerError('Invalid recipient number', 'INVALID_RECIPIENT', 400, 'req-400')
    );

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'invalid-dest')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem inválida',
        },
        idempotencyKey: 'invalid-dest',
      });

    await expectBrokerFailure(response, ticket.id, {
      status: 400,
      brokerCode: 'INVALID_RECIPIENT',
      requestId: 'req-400',
      canonicalCode: 'INVALID_TO',
    });
  });

  it('normalizes rate limit responses into RATE_LIMITED', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    sendMessageMock.mockRejectedValueOnce(
      new WhatsAppBrokerError('Rate limit reached', 'RATE_LIMIT_EXCEEDED', 429, 'req-429')
    );

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'timeout-429')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem bloqueada por rate limit',
        },
        idempotencyKey: 'timeout-429',
      });

    await expectBrokerFailure(response, ticket.id, {
      status: 429,
      brokerCode: 'RATE_LIMIT_EXCEEDED',
      requestId: 'req-429',
      canonicalCode: 'RATE_LIMITED',
    });
  });

  it('never forwards broker credential failures (401) as an operator 401', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    sendMessageMock.mockRejectedValueOnce(new WhatsAppBrokerError('Invalid API key', 'BROKER_AUTH', 401, 'req-401'));

    const app = buildApp();
    const response = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'broker-auth')
      .send({
        instanceId: 'instance-001',
        payload: { type: 'text', text: 'Credencial do broker inválida' },
        idempotencyKey: 'broker-auth',
      });

    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({
      error: { code: 'BROKER_ERROR', details: { brokerCode: 'BROKER_AUTH', brokerStatus: 401 } },
    });
  });

  it('normalizes broker errors on the contact send route as well', async () => {
    enableOutreachOnWeekday();
    sendMessageMock.mockRejectedValueOnce(
      new WhatsAppBrokerError('Session disconnected', 'SESSION_NOT_CONNECTED', 409, 'req-contact-409')
    );

    const app = buildApp();
    const response = await request(app)
      .post('/api/contacts/contact-123/messages')
      .set('Idempotency-Key', 'contact-instance-down')
      .send({
        to: '+554499999999',
        instanceId: 'instance-001',
        payload: { type: 'text', text: 'Mensagem pelo contato' },
        idempotencyKey: 'contact-instance-down',
      });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'INSTANCE_NOT_CONNECTED',
        details: { brokerCode: 'SESSION_NOT_CONNECTED', brokerStatus: 409, requestId: 'req-contact-409' },
      },
    });
  });

  it('returns cached response when idempotency key is reused', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();

    const first = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'idem-123')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem idempotente',
        },
        idempotencyKey: 'idem-123',
      });

    expect(first.status).toBe(202);
    const messageId = first.body.messageId;

    sendMessageMock.mockClear();

    const second = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'idem-123')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem idempotente',
        },
        idempotencyKey: 'idem-123',
      });

    expect(second.status).toBe(202);
    expect(second.body.messageId).toBe(messageId);
    expect(second.body.status).toBe(first.body.status);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('creates a fallback queue automatically when tenant has none', async () => {
    const tenantId = 'tenant-fallback';
    const contact: MockContact = {
      id: 'contact-fallback',
      tenantId,
      name: 'Fallback Contact',
      primaryPhone: '+551197778888',
      phone: '+551197778888',
      email: null,
      document: null,
      avatar: null,
      tags: [],
      customFields: {},
      lastInteractionAt: new Date(),
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    contacts.set(contact.id, contact);

    queueFindFirstMock.mockResolvedValueOnce(null);
    queueUpsertMock.mockResolvedValueOnce({
      id: 'queue-fallback',
      tenantId,
      name: 'Atendimento Geral',
      orderIndex: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    whatsAppInstanceFindUniqueMock.mockImplementation(async () => ({
      id: 'instance-001',
      tenantId,
      name: 'Fallback Instance',
      brokerId: 'broker-fallback',
      status: 'connected',
      connected: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    // Sem ticket aberto o envio é iniciado pela empresa (reengajamento: o contato escreveu antes): exige
    // outreach ativo e horário de contato — relógio fixo numa terça às 11:00 de São Paulo.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-24T14:00:00.000Z'));
    tenantFindUniqueMock.mockResolvedValue({
      settings: { outreach: { enabled: true, identity: { companyName: 'ACME', cnpj: '00.000.000/0001-00', partnerBank: 'Banco X' } } },
    });

    const app = buildApp({ tenantId, id: 'operator-fallback' });
    const response = await request(app)
      .post(`/api/contacts/${contact.id}/messages`)
      .set('Idempotency-Key', 'test-fallback-queue')
      .send({
        to: contact.phone,
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem via fila automática',
        },
        idempotencyKey: 'test-fallback-queue',
      });

    expect(response.status).toBe(202);
    expect(queueFindFirstMock).toHaveBeenCalled();
    expect(queueUpsertMock).toHaveBeenCalledWith({
      where: {
        tenantId_name: {
          tenantId,
          name: 'Atendimento Geral',
        },
      },
      update: {},
      create: expect.objectContaining({
        tenantId,
        name: 'Atendimento Geral',
      }),
    });
    expect(response.body.queued).toBe(true);
    expect(response.body.ticketId).toBeTruthy();
    expect(sendMessageMock).toHaveBeenCalledWith(
      'broker-fallback',
      expect.objectContaining({
        to: contact.phone,
      }),
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    );
  });

  it('surfaces normalized broker errors for ad-hoc sends', async () => {
    enableOutreachOnWeekday();
    sendMessageMock.mockRejectedValueOnce(
      new WhatsAppBrokerError('Invalid destination number', 'INVALID_DESTINATION', 400, 'adhoc-400')
    );

    const app = buildApp();
    const response = await request(app)
      .post('/api/integrations/whatsapp/instances/instance-001/messages')
      .set('Idempotency-Key', 'adhoc-fail')
      .send({
        to: '+55 44 9999-9999',
        payload: {
          type: 'text',
          text: 'Falha controlada',
        },
        idempotencyKey: 'adhoc-fail',
      });

    // 7809605f: o erro do broker é propagado (status do broker + código bruto), não mais 202/FAILED.
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: { code: 'INVALID_DESTINATION', details: { requestId: 'adhoc-400' } },
    });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
  });

  it('rejects ad-hoc sends when the WhatsApp instance is disconnected', async () => {
    whatsAppInstanceFindUniqueMock.mockResolvedValueOnce({
      id: 'instance-001',
      tenantId: 'tenant-123',
      name: 'Test instance',
      brokerId: 'broker-1',
      status: 'disconnected',
      connected: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const app = buildApp();

    const response = await request(app)
      .post('/api/integrations/whatsapp/instances/instance-001/messages')
      .set('Idempotency-Key', 'adhoc-offline')
      .send({
        to: '+55 44 9999-9999',
        payload: {
          type: 'text',
          text: 'Mensagem com instância offline',
        },
        idempotencyKey: 'adhoc-offline',
      });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'INSTANCE_DISCONNECTED',
      },
    });
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('enforces basic rate limiting per instance', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    const app = buildApp();

    for (let i = 0; i < 5; i += 1) {
      const result = await request(app)
        .post(`/api/tickets/${ticket.id}/messages`)
        .set('Idempotency-Key', `rate-key-${i}`)
        .send({
          instanceId: 'instance-001',
          payload: {
            type: 'text',
            text: `Mensagem ${i}`,
          },
          idempotencyKey: `rate-key-${i}`,
        });

      expect(result.status).toBe(202);
    }

    const limited = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'rate-key-overflow')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem adicional',
        },
        idempotencyKey: 'rate-key-overflow',
      });

    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
      },
    });
  });

  it('opens circuit breaker after repeated broker failures', async () => {
    const ticket = await createTicket({
      tenantId: 'tenant-123',
      contactId: 'contact-123',
      queueId: 'queue-1',
      channel: 'WHATSAPP',
      metadata: { whatsappInstanceId: 'instance-001' },
      priority: 'NORMAL',
      tags: [],
    });
    tickets.set(ticket.id, ticket);

    sendMessageMock.mockImplementation(async () => {
      throw new WhatsAppBrokerError('Broker unavailable', 'BROKER_DOWN', 502, 'req-circuit');
    });

    const app = buildApp();

    for (let i = 0; i < 5; i += 1) {
      const attempt = await request(app)
        .post(`/api/tickets/${ticket.id}/messages`)
        .set('Idempotency-Key', `circuit-${i}`)
        .send({
          instanceId: 'instance-001',
          payload: {
            type: 'text',
            text: `Mensagem falha ${i}`,
          },
          idempotencyKey: `circuit-${i}`,
        });

      // adae3c03: 5xx após o disparo deixa o resultado incerto -> mensagem fica PENDING para conciliação.
      expect(attempt.status).toBe(202);
      expect(attempt.body.status).toBe('PENDING');
    }

    const blocked = await request(app)
      .post(`/api/tickets/${ticket.id}/messages`)
      .set('Idempotency-Key', 'circuit-blocked')
      .send({
        instanceId: 'instance-001',
        payload: {
          type: 'text',
          text: 'Mensagem bloqueada pelo circuito',
        },
        idempotencyKey: 'circuit-blocked',
      });

    expect(blocked.status).toBe(423);
    expect(blocked.body.error).toMatchObject({ code: 'WHATSAPP_CIRCUIT_OPEN' });
    expect(sendMessageMock).toHaveBeenCalledTimes(5);
  });

});

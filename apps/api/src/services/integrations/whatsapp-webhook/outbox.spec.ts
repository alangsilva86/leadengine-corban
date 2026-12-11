import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = {
  id: string; tenantId: string; instanceId: string; credentialId: string; eventKey: string; to: string; text: string;
  priority: number; status: string; attempts: number; nextAttemptAt: Date; expiresAt: Date; lastErrorCode: string | null;
  createdAt: Date; updatedAt: Date;
};

const state = vi.hoisted(() => ({ rows: [] as Row[], clock: new Date('2026-12-11T18:00:00Z'), seq: 0 }));
const mocks = vi.hoisted(() => ({ send: vi.fn(), findInstance: vi.fn() }));

/** Compara um campo com o filtro do Prisma usado pela fila (valor, in, not, gte, gt, lte, lt). */
const fieldMatches = (value: unknown, filter: unknown): boolean => {
  if (filter === null || typeof filter !== 'object' || filter instanceof Date) return value === filter || (value instanceof Date && filter instanceof Date && +value === +filter);
  const f = filter as Record<string, unknown>;
  const n = (x: unknown) => (x instanceof Date ? +x : (x as number));
  return (!('in' in f) || (f.in as unknown[]).includes(value))
    && (!('not' in f) || value !== f.not)
    && (!('gte' in f) || n(value) >= n(f.gte)) && (!('gt' in f) || n(value) > n(f.gt))
    && (!('lte' in f) || n(value) <= n(f.lte)) && (!('lt' in f) || n(value) < n(f.lt));
};
const matches = (row: Row, where: Record<string, unknown> = {}): boolean => Object.entries(where).every(([key, filter]) => {
  if (key === 'OR') return (filter as Record<string, unknown>[]).some((option) => matches(row, option));
  if (key === 'instanceId_eventKey') {
    const { instanceId, eventKey } = filter as { instanceId: string; eventKey: string };
    return row.instanceId === instanceId && row.eventKey === eventKey;
  }
  return fieldMatches(row[key as keyof Row], filter);
});
const ordered = (rows: Row[], orderBy: unknown) => {
  const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Record<string, 'asc' | 'desc'>[];
  return [...rows].sort((a, b) => {
    for (const key of keys) {
      const [field, direction] = Object.entries(key)[0]!;
      const diff = +(a[field as keyof Row] as number | Date) - +(b[field as keyof Row] as number | Date);
      if (diff) return direction === 'desc' ? -diff : diff;
    }
    return 0;
  });
};

vi.mock('../../../lib/prisma', () => {
  const outbox = {
    findUnique: async ({ where }: { where: Record<string, unknown> }) => state.rows.find((row) => matches(row, where)) ?? null,
    findFirst: async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: unknown }) => {
      const row = ordered(state.rows.filter((item) => matches(item, where)), orderBy)[0];
      return row ? { ...row, credential: { phoneNumber: '5544999991234' } } : null;
    },
    findMany: async ({ where }: { where: Record<string, unknown> }) =>
      [...new Set(state.rows.filter((row) => matches(row, where)).map((row) => row.instanceId))].map((instanceId) => ({ instanceId })),
    count: async ({ where }: { where: Record<string, unknown> }) => state.rows.filter((row) => matches(row, where)).length,
    create: async ({ data }: { data: Partial<Row> }) => {
      if (state.rows.some((row) => row.instanceId === data.instanceId && row.eventKey === data.eventKey)) {
        const { Prisma } = await import('@prisma/client');
        throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
      }
      state.seq += 1;
      const row = {
        id: `row-${state.seq}`, status: 'PENDING', attempts: 0, lastErrorCode: null,
        createdAt: new Date(state.clock.getTime() + state.seq), updatedAt: state.clock, ...data,
      } as Row;
      state.rows.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => Object.assign(state.rows.find((row) => row.id === where.id)!, data, { updatedAt: state.clock }),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hits = state.rows.filter((row) => matches(row, where));
      for (const row of hits) {
        const { attempts, ...rest } = data as { attempts?: { increment: number } };
        Object.assign(row, rest, { updatedAt: state.clock });
        if (attempts) row.attempts += attempts.increment;
      }
      return { count: hits.length };
    },
    deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
      const before = state.rows.length;
      state.rows = state.rows.filter((row) => !matches(row, where));
      return { count: before - state.rows.length };
    },
    groupBy: async ({ by, where }: { by: [keyof Row]; where: Record<string, unknown> }) => {
      const counts = new Map<unknown, number>();
      for (const row of state.rows.filter((item) => matches(item, where))) counts.set(row[by[0]], (counts.get(row[by[0]]) ?? 0) + 1);
      return [...counts].map(([value, total]) => ({ [by[0]]: value, _count: { _all: total } }));
    },
  };
  return { prisma: { whatsAppWebhookOutbox: outbox, whatsAppInstance: { findUnique: mocks.findInstance } } };
});
vi.mock('../../../features/whatsapp-transport', () => ({ getWhatsAppTransport: () => ({ mode: 'http' }) }));
vi.mock('../../ticket-service', () => ({
  sendAdHoc: mocks.send,
  rateKeyForInstance: () => 'tenant-1:instance-1',
  resolveInstanceRateLimit: () => 0,
}));
vi.mock('../../outreach/settings', () => ({ loadOutreachSettings: async () => ({ limits: { pacingSeconds: 90 } }) }));

import { OutreachPolicyError } from '../../outreach/errors';
import {
  acceptWebhookMessage, classifyFailure, PRIORITY, runWebhookOutboxTick, webhookOutboxSummary, WebhookDeliveryError,
} from './outbox';

const now = () => state.clock;
const after = (seconds: number) => new Date(state.clock.getTime() + seconds * 1000);
const message = (eventKey: string, to = '+5544999990001') => ({
  tenantId: 'tenant-1', instanceId: 'instance-1', credentialId: 'credential-1', phoneNumber: '5544999991234',
  to, text: 'Olá! Aqui é da Empresa. Para sair, responda SAIR.', eventKey,
});
const pacing = (retryInSeconds = 90) => new OutreachPolicyError('OUTREACH_PACING', { retryAt: after(retryInSeconds).toISOString() });

describe('fila do webhook da URA', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.rows = [];
    state.seq = 0;
    state.clock = new Date('2026-12-11T18:00:00Z');
    mocks.findInstance.mockResolvedValue({ id: 'instance-1', tenantId: 'tenant-1', phoneNumber: '5544999991234', connected: true });
    mocks.send.mockResolvedValue({ status: 'PENDING' });
  });

  it('envia na hora quando nada espera a vez, com a autorização da URA para aquele telefone', async () => {
    const result = await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    expect(result.status).toBe('sent');
    // Fica o registro do desfecho, sem o texto.
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ status: 'SENT', text: '', lastErrorCode: null });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'instance-1', tenantId: 'tenant-1', to: '+5544999990001', idempotencyKey: 'a' }),
      expect.objectContaining({ kitvoxAuthorization: { credentialId: 'credential-1', eventKey: 'a', phone: '+5544999990001' } }),
    );
  });

  it('guarda para depois o que o ritmo do número recusa, em vez de perder a mensagem', async () => {
    mocks.send.mockRejectedValueOnce(pacing(60));
    const result = await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    expect(result).toMatchObject({ status: 'queued', reason: 'OUTREACH_PACING' });
    expect(state.rows[0]).toMatchObject({ status: 'PENDING', priority: 1, nextAttemptAt: after(60), lastErrorCode: 'OUTREACH_PACING' });
    // Validade da prioridade normal: 4 horas.
    expect(state.rows[0]!.expiresAt).toEqual(after(4 * 3600));
  });

  it('quem chega depois entra atrás de quem já espera com prioridade igual ou maior, sem disputar a vez', async () => {
    mocks.send.mockRejectedValueOnce(pacing(60));
    await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    const second = await acceptWebhookMessage(message('b', '+5544999990002'), PRIORITY.normal, now());
    expect(second).toMatchObject({ status: 'queued', reason: 'QUEUE_ORDER' });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    // Prioridade alta não fica atrás de mensagem normal: tenta agora.
    const high = await acceptWebhookMessage(message('c', '+5544999990003'), PRIORITY.high, now());
    expect(high.status).toBe('sent');
    expect(mocks.send).toHaveBeenCalledTimes(2);
    // E o que esperava só volta a tentar depois do intervalo de ritmo.
    const waiting = state.rows.filter((row) => row.status === 'PENDING');
    expect(waiting).toHaveLength(2);
    expect(waiting.every((row) => +row.nextAttemptAt >= +after(90))).toBe(true);
  });

  it('recusa definitiva não espera: a URA recebe o erro e o motivo fica registrado; repetir o pedido avalia de novo', async () => {
    mocks.send.mockRejectedValueOnce(new OutreachPolicyError('FIRST_MESSAGE_NONCOMPLIANT', { missing: ['COMPANY_NAME'] }));
    await expect(acceptWebhookMessage(message('a'), PRIORITY.normal, now())).rejects.toMatchObject({ code: 'FIRST_MESSAGE_NONCOMPLIANT' });
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ status: 'FAILED', lastErrorCode: 'FIRST_MESSAGE_NONCOMPLIANT', text: '' });
    expect(await webhookOutboxSummary('instance-1', now())).toMatchObject({
      pending: 0, failed: 1, reasons: [{ code: 'FIRST_MESSAGE_NONCOMPLIANT', count: 1 }],
    });

    // Texto corrigido na URA e o mesmo evento de novo: agora sai.
    const retry = await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    expect(retry.status).toBe('sent');
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ status: 'SENT' });
  });

  it('evento já enviado na hora não sai de novo quando a URA repete', async () => {
    await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    const repeat = await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    expect(repeat).toEqual({ status: 'duplicate', state: 'SENT', retryAt: null });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('não guarda o que só poderia sair depois da validade', async () => {
    // Teto do dia: só amanhã. A mensagem de prioridade baixa vale 2 horas.
    mocks.send.mockRejectedValueOnce(new OutreachPolicyError('OUTREACH_DAILY_CAP_REACHED', { resetAt: after(9 * 3600).toISOString() }));
    await expect(acceptWebhookMessage(message('a'), PRIORITY.low, now())).rejects.toMatchObject({ code: 'OUTREACH_DAILY_CAP_REACHED' });
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ status: 'EXPIRED', lastErrorCode: 'OUTREACH_DAILY_CAP_REACHED' });
  });

  it('o mesmo evento repetido pela URA não é enviado nem guardado duas vezes', async () => {
    mocks.send.mockRejectedValueOnce(pacing());
    await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    const repeat = await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    expect(repeat).toMatchObject({ status: 'duplicate', state: 'PENDING' });
    expect(state.rows).toHaveLength(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('número desconectado: a mensagem espera a reconexão', async () => {
    mocks.findInstance.mockResolvedValueOnce({ id: 'instance-1', tenantId: 'tenant-1', phoneNumber: '5544999991234', connected: false });
    const result = await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    expect(result).toMatchObject({ status: 'queued', reason: 'INSTANCE_DISCONNECTED' });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('token emitido para outro número não envia nem guarda', async () => {
    mocks.findInstance.mockResolvedValueOnce({ id: 'instance-1', tenantId: 'tenant-1', phoneNumber: '5544988887777', connected: true });
    await expect(acceptWebhookMessage(message('a'), PRIORITY.normal, now())).rejects.toBeInstanceOf(WebhookDeliveryError);
    expect(state.rows.filter((row) => row.status === 'PENDING')).toHaveLength(0);
    expect(state.rows[0]).toMatchObject({ status: 'FAILED', lastErrorCode: 'WEBHOOK_NUMBER_CHANGED' });
  });

  it('a rotina envia primeiro a maior prioridade, uma por número, e segura as outras pelo intervalo de ritmo', async () => {
    mocks.send.mockRejectedValueOnce(pacing(30));
    await acceptWebhookMessage(message('normal-1', '+5544999990001'), PRIORITY.normal, now());
    await acceptWebhookMessage(message('normal-2', '+5544999990002'), PRIORITY.normal, now());
    mocks.send.mockRejectedValueOnce(pacing(30));
    await acceptWebhookMessage(message('alta', '+5544999990003'), PRIORITY.high, now());
    expect(state.rows).toHaveLength(3);

    state.clock = after(31);
    mocks.send.mockClear();
    await runWebhookOutboxTick(now());
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0]).toMatchObject({ idempotencyKey: 'alta' });
    const byKey = (key: string) => state.rows.find((row) => row.eventKey === key)!;
    expect(byKey('alta').status).toBe('SENT');
    expect(byKey('normal-1')).toMatchObject({ status: 'PENDING', nextAttemptAt: after(90) });

    // Passado o ritmo, sai a normal mais antiga.
    state.clock = after(91);
    await runWebhookOutboxTick(now());
    expect(byKey('normal-1').status).toBe('SENT');
    expect(byKey('normal-2').status).toBe('PENDING');
  });

  it('na rotina, recusa definitiva encerra a mensagem com o motivo e a validade vencida descarta', async () => {
    mocks.send.mockRejectedValueOnce(pacing(30));
    await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    await acceptWebhookMessage(message('b', '+5544999990002'), PRIORITY.low, now());

    state.clock = after(31);
    mocks.send.mockRejectedValueOnce(new OutreachPolicyError('CONTACT_OPTED_OUT', { reason: 'OPT_OUT' }));
    await runWebhookOutboxTick(now());
    expect(state.rows.find((row) => row.eventKey === 'a')).toMatchObject({ status: 'FAILED', lastErrorCode: 'CONTACT_OPTED_OUT', attempts: 1, text: '' });

    // A de prioridade baixa vale 2 horas a partir da chegada.
    state.clock = new Date('2026-12-11T20:00:01Z');
    mocks.send.mockClear();
    await runWebhookOutboxTick(now());
    expect(state.rows.find((row) => row.eventKey === 'b')).toMatchObject({ status: 'EXPIRED' });
    expect(mocks.send).not.toHaveBeenCalled();

    expect(await webhookOutboxSummary('instance-1', now())).toMatchObject({
      pending: 0, sent: 0, failed: 1, expired: 1, nextAttemptAt: null,
    });
  });

  it('fora do horário de contato só aquela mensagem espera; as outras seguem', async () => {
    mocks.send.mockRejectedValueOnce(pacing(30));
    await acceptWebhookMessage(message('a'), PRIORITY.normal, now());
    await acceptWebhookMessage(message('b', '+5544999990002'), PRIORITY.normal, now());

    state.clock = after(31);
    mocks.send.mockRejectedValueOnce(new OutreachPolicyError('OUTSIDE_CONTACT_HOURS', { nextWindowAt: after(3600).toISOString() }));
    await runWebhookOutboxTick(now());
    const a = state.rows.find((row) => row.eventKey === 'a')!;
    const b = state.rows.find((row) => row.eventKey === 'b')!;
    expect(a).toMatchObject({ status: 'PENDING', lastErrorCode: 'OUTSIDE_CONTACT_HOURS', nextAttemptAt: after(3600) });
    expect(+b.nextAttemptAt).toBeLessThanOrEqual(+now());
  });

  it('classifica as recusas: passageira espera, definitiva encerra, banimento nunca insiste', () => {
    const at = now();
    expect(classifyFailure(pacing(45), at)).toMatchObject({ kind: 'defer', retryAt: after(45), instanceWide: true });
    expect(classifyFailure(new OutreachPolicyError('NUMBER_RESTRICTED', { reason: 'BANNED', until: null, hardStop: true }), at))
      .toEqual({ kind: 'reject', code: 'NUMBER_RESTRICTED' });
    expect(classifyFailure(new OutreachPolicyError('NUMBER_RESTRICTED', { reason: 'BROKER_STATE_UNKNOWN', until: null }), at))
      .toMatchObject({ kind: 'defer', retryAt: after(600) });
    expect(classifyFailure(new OutreachPolicyError('CONTACT_FOLLOW_UP_TOO_SOON', { retryAt: after(3 * 86_400).toISOString() }), at))
      .toEqual({ kind: 'reject', code: 'CONTACT_FOLLOW_UP_TOO_SOON' });
    expect(classifyFailure(new Error('conexão caiu'), at)).toEqual({ kind: 'unknown', code: 'UNEXPECTED' });
  });
});

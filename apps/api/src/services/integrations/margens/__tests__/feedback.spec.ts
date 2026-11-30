import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb, type FakePrisma } from './fake-prisma';
import { contacts, handoffEvent, NOW, PERSON_KEY_2, phone, PHONE_A, PHONE_B, vinculo } from './fixtures';

const state = vi.hoisted(() => ({ db: null as unknown as FakeDb, prisma: null as unknown as FakePrisma }));

vi.mock('../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { logger } from '../../../../config/logger';
import {
  emitContactFeedback,
  emitContactFeedbackInTransaction,
  insertFeedbackEvents,
  loadMargensVinculoIds,
  parseFeedbackQuery,
  readFeedbackPage,
  type FeedbackDraft,
} from '../feedback';
import { processMargensEvents } from '../process-events';

type Row = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Contato com um vínculo do Margens (vin_001) em cada tenant pedido; devolve o id do contato. */
const handoff = async (tenantId = 't1', event: Row = handoffEvent()): Promise<string> => {
  const { results } = await processMargensEvents(tenantId, [event], { now: NOW });
  expect(results[0]!.status).toBe('applied');
  const externalId = ((event.data as Row).vinculo as Row).vinculoId;
  return state.db.vinculos.find((row) => row.tenantId === tenantId && row.externalId === externalId)!.contactId as string;
};

const replied = (ref: string): FeedbackDraft => ({ type: 'contact.replied', data: { channel: 'WHATSAPP' }, ref });

const emitMany = async (tenantId: string, contactId: string, count: number, prefix = 'm') => {
  for (let index = 1; index <= count; index += 1) {
    expect(await emitContactFeedback({ tenantId, contactId, drafts: [replied(`${prefix}-${index}`)] })).toBe(1);
  }
};

const page = (tenantId: string, after: string | null, limit = 200) =>
  readFeedbackPage(tenantId, { after: after === null ? null : BigInt(after), limit });

let db: FakeDb;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.mocked(logger.error).mockClear();
  db = createFakeDb();
  db.tenants.push({ id: 't1', isActive: true, settings: {} }, { id: 't2', isActive: true, settings: {} });
  state.db = db;
  state.prisma = createFakePrisma(db);
});
afterEach(() => vi.useRealTimers());

describe('emissão', () => {
  it('só contato com vínculo vindo do Margens gera evento, sempre com os vinculoIds dele (id do Margens)', async () => {
    const contactId = await handoff();
    await handoff('t1', handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_009', matricula: '000777' }) })); // mesma pessoa, 2º vínculo
    const outsider = (await state.prisma.contact!.create({ data: { tenantId: 't1', fullName: 'Contato Sem Vínculo' } })) as Row;

    expect(await loadMargensVinculoIds(state.prisma as never, 't1', contactId)).toEqual(['vin_001', 'vin_009']);
    expect(await emitContactFeedback({ tenantId: 't1', contactId, drafts: [replied('m-1')] })).toBe(1);
    expect(await emitContactFeedback({ tenantId: 't1', contactId: outsider.id as string, drafts: [replied('m-2')] })).toBe(0);
    // Vínculo de outra origem não conta.
    await state.prisma.contactVinculo!.create({ data: { tenantId: 't1', contactId: outsider.id, source: 'outro-sistema', externalId: 'x1', observedAt: NOW } });
    expect(await emitContactFeedback({ tenantId: 't1', contactId: outsider.id as string, drafts: [replied('m-3')] })).toBe(0);

    expect(db.feedbackEvents).toHaveLength(1);
    expect(db.feedbackEvents[0]).toMatchObject({
      tenantId: 't1',
      provider: 'margens',
      type: 'contact.replied',
      seq: null,
      contactId,
      ref: 'm-1',
      payload: { channel: 'WHATSAPP', vinculoIds: ['vin_001', 'vin_009'] },
    });
    expect(db.feedbackEvents[0]!.id).toMatch(UUID);
  });

  it('é idempotente por fato (tipo + ref): reemitir não duplica; sem ref, cada emissão é um evento', async () => {
    const contactId = await handoff();
    expect(await emitContactFeedback({ tenantId: 't1', contactId, drafts: [replied('m-1')] })).toBe(1);
    expect(await emitContactFeedback({ tenantId: 't1', contactId, drafts: [replied('m-1')] })).toBe(0);
    // Mesma ref em outro tipo é outro fato.
    expect(await emitContactFeedback({ tenantId: 't1', contactId, drafts: [{ type: 'contact.opted_out', data: { reason: 'OPT_OUT' }, ref: 'm-1' }] })).toBe(1);
    expect(await emitContactFeedback({ tenantId: 't1', contactId, drafts: [{ type: 'contact.replied', data: { channel: 'WHATSAPP' } }] })).toBe(1);
    expect(await emitContactFeedback({ tenantId: 't1', contactId, drafts: [{ type: 'contact.replied', data: { channel: 'WHATSAPP' } }] })).toBe(1);
    expect(db.feedbackEvents).toHaveLength(4);
  });

  it('falha ao gravar NÃO lança: é registrada em log e devolve 0', async () => {
    const contactId = await handoff();
    state.prisma.failNext('integrationFeedbackEvent', 'createMany', new Error('banco indisponível'));
    await expect(emitContactFeedback({ tenantId: 't1', contactId, drafts: [replied('m-1')] })).resolves.toBe(0);
    state.prisma.failNext('contactVinculo', 'findMany', new Error('banco indisponível'));
    await expect(emitContactFeedback({ tenantId: 't1', contactId, drafts: [replied('m-2')] })).resolves.toBe(0);

    expect(db.feedbackEvents).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      'integrations.margens.feedback.emit_failed',
      expect.objectContaining({ tenantId: 't1', contactId, types: ['contact.replied'], error: 'banco indisponível' })
    );
  });

  it('dentro de uma transação: o evento entra junto com o fato; se a gravação falhar, só ela é desfeita (SAVEPOINT)', async () => {
    const contactId = await handoff();
    const leadId = db.leads[0]!.id as string;
    const activity = (title: string) => ({ tenantId: 't1', leadId, type: 'NOTE_ADDED', title, occurredAt: NOW });

    // 1. Sucesso: fato e evento confirmados juntos.
    await state.prisma.$transaction(async (tx) => {
      await tx.leadActivity!.create({ data: activity('fato 1') });
      expect(await emitContactFeedbackInTransaction(tx as never, { tenantId: 't1', contactId, drafts: [replied('a-1')] })).toBe(1);
    });
    expect(db.feedbackEvents.map((row) => row.ref)).toEqual(['a-1']);

    // 2. A gravação do evento falha: a transação do fato continua válida e é confirmada sem o evento.
    state.prisma.failNext('integrationFeedbackEvent', 'createMany', new Error('tabela indisponível'));
    await state.prisma.$transaction(async (tx) => {
      await tx.leadActivity!.create({ data: activity('fato 2') });
      await expect(emitContactFeedbackInTransaction(tx as never, { tenantId: 't1', contactId, drafts: [replied('a-2')] })).resolves.toBe(0);
      await tx.leadActivity!.create({ data: activity('fato 2b') });
    });
    expect(db.leadActivities.map((row) => row.title)).toEqual(expect.arrayContaining(['fato 1', 'fato 2', 'fato 2b']));
    expect(db.feedbackEvents.map((row) => row.ref)).toEqual(['a-1']);
    expect(logger.error).toHaveBeenCalledWith('integrations.margens.feedback.emit_failed', expect.objectContaining({ inTransaction: true }));

    // 3. O fato é desfeito (rollback): o evento some com ele.
    await expect(
      state.prisma.$transaction(async (tx) => {
        await emitContactFeedbackInTransaction(tx as never, { tenantId: 't1', contactId, drafts: [replied('a-3')] });
        throw new Error('o fato falhou depois');
      })
    ).rejects.toThrow('o fato falhou depois');
    expect(db.feedbackEvents.map((row) => row.ref)).toEqual(['a-1']);
  });

  it('insertFeedbackEvents (emissão estrita) lança quando não consegue gravar', async () => {
    const contactId = await handoff();
    state.prisma.failNext('integrationFeedbackEvent', 'createMany', new Error('banco indisponível'));
    await expect(
      insertFeedbackEvents(state.prisma as never, { tenantId: 't1', contactId, vinculoIds: ['vin_001'], drafts: [replied('s-1')] })
    ).rejects.toThrow('banco indisponível');
  });
});

describe('leitura da fila (cursor e paginação)', () => {
  it('devolve o envelope do contrato em ordem crescente de seq, sem os campos internos', async () => {
    const contactId = await handoff();
    await emitMany('t1', contactId, 3);

    const result = await page('t1', null);

    expect(result.events.map((event) => event.seq)).toEqual(['1', '2', '3']);
    expect(result).toMatchObject({ nextCursor: '3', hasMore: false });
    const [first] = result.events;
    expect(first).toEqual({
      id: expect.stringMatching(UUID),
      type: 'contact.replied',
      version: 1,
      occurredAt: NOW.toISOString(),
      seq: '1',
      data: { channel: 'WHATSAPP', vinculoIds: ['vin_001'] },
    });
    // O id é estável: reler a mesma página devolve os mesmos ids e os mesmos seq.
    const again = await page('t1', null);
    expect(again.events.map((event) => [event.id, event.seq])).toEqual(result.events.map((event) => [event.id, event.seq]));
  });

  it('pagina com after + limit; nextCursor é o seq do último evento, ou o after recebido se a página veio vazia', async () => {
    const contactId = await handoff();
    await emitMany('t1', contactId, 5);

    const first = await page('t1', null, 2);
    expect(first.events.map((event) => event.seq)).toEqual(['1', '2']);
    expect(first).toMatchObject({ nextCursor: '2', hasMore: true });

    const second = await page('t1', first.nextCursor, 2);
    expect(second.events.map((event) => event.seq)).toEqual(['3', '4']);
    expect(second).toMatchObject({ nextCursor: '4', hasMore: true });

    const third = await page('t1', second.nextCursor, 2);
    expect(third.events.map((event) => event.seq)).toEqual(['5']);
    expect(third).toMatchObject({ nextCursor: '5', hasMore: false });

    expect(await page('t1', '5', 2)).toEqual({ events: [], nextCursor: '5', hasMore: false });
    // Página exata: não anuncia "tem mais" sem ter.
    expect(await page('t1', '3', 2)).toMatchObject({ nextCursor: '5', hasMore: false });
    // Cursor além do fim e fila vazia.
    expect(await page('t1', '999')).toEqual({ events: [], nextCursor: '999', hasMore: false });
    expect(await page('t2', null)).toEqual({ events: [], nextCursor: '0', hasMore: false });
  });

  it('só numera o que a página precisa: o resto da fila fica sem seq até ser buscado', async () => {
    const contactId = await handoff();
    await emitMany('t1', contactId, 6);
    await page('t1', null, 2);
    // limit + 1 linhas numeradas (a extra é a que responde "hasMore").
    expect(db.feedbackEvents.filter((row) => row.seq !== null)).toHaveLength(3);
    const rest = await page('t1', '2');
    expect(rest.events.map((event) => event.seq)).toEqual(['3', '4', '5', '6']);
  });

  it('linha confirmada FORA DE ORDEM não é pulada: quem confirma depois recebe seq maior que o cursor de quem já leu', async () => {
    const contactId = await handoff();
    await emitMany('t1', contactId, 2);
    const first = await page('t1', null);
    expect(first.events.map((event) => event.seq)).toEqual(['1', '2']);

    // Uma transação que começou ANTES das duas acima (createdAt mais antigo) só confirma agora. Com seq atribuído no
    // INSERT ela teria ficado com um número menor que o cursor "2" e nunca mais seria lida.
    db.feedbackEvents.push({
      id: '00000000-0000-4000-8000-00000000000a',
      tenantId: 't1',
      provider: 'margens',
      seq: null,
      type: 'lead.stage_changed',
      payload: { from: 'novo', to: 'contato', vinculoIds: ['vin_001'] },
      contactId,
      ref: 'late',
      occurredAt: new Date(NOW.getTime() - 60_000),
      createdAt: new Date(NOW.getTime() - 60_000),
    });

    const second = await page('t1', first.nextCursor);
    expect(second.events).toHaveLength(1);
    expect(second.events[0]).toMatchObject({ id: '00000000-0000-4000-8000-00000000000a', seq: '3', type: 'lead.stage_changed' });
    // Os números já entregues não mudam, e a releitura desde o início traz tudo, sem buraco nem repetição.
    const all = await page('t1', null);
    expect(all.events.map((event) => event.seq)).toEqual(['1', '2', '3']);
    expect(all.events.slice(0, 2).map((event) => event.id)).toEqual(first.events.map((event) => event.id));
  });

  it('linhas que chegam entre duas buscas entram na ordem em que foram gravadas, sempre depois do cursor', async () => {
    const contactId = await handoff();
    await emitMany('t1', contactId, 1, 'a');
    const cursor = (await page('t1', null)).nextCursor;
    vi.setSystemTime(new Date(NOW.getTime() + 1_000));
    await emitMany('t1', contactId, 1, 'b');
    vi.setSystemTime(new Date(NOW.getTime() + 2_000));
    await emitMany('t1', contactId, 1, 'c');

    const next = await page('t1', cursor);
    expect(next.events.map((event) => event.seq)).toEqual(['2', '3']);
    const refs = next.events.map((event) => db.feedbackEvents.find((row) => row.id === event.id)!.ref);
    expect(refs).toEqual(['b-1', 'c-1']);
  });

  it('parseFeedbackQuery: after opcional, limit de 1 a 200 (padrão 200); qualquer outra coisa é inválida', () => {
    expect(parseFeedbackQuery({})).toEqual({ after: null, limit: 200 });
    expect(parseFeedbackQuery({ after: '12', limit: '50' })).toEqual({ after: 12n, limit: 50 });
    expect(parseFeedbackQuery({ after: '0', limit: '1' })).toEqual({ after: 0n, limit: 1 });
    expect(parseFeedbackQuery({ after: '123456789012345678' })).toEqual({ after: 123456789012345678n, limit: 200 });
    for (const bad of [
      { limit: '0' },
      { limit: '201' },
      { limit: '10.5' },
      { limit: '-1' },
      { limit: 'abc' },
      { limit: ['1', '2'] },
      { after: '-1' },
      { after: '1.5' },
      { after: 'abc' },
      { after: '' },
      { after: '1234567890123456789' },
      { after: ['1', '2'] },
    ]) {
      expect(parseFeedbackQuery(bad)).toBeNull();
    }
  });
});

describe('isolamento entre tenants', () => {
  it('cada tenant tem a própria fila e o próprio cursor; um nunca enxerga o evento do outro', async () => {
    const c1 = await handoff('t1');
    const c2 = await handoff('t2', handoffEvent({ vinculo: vinculo({ vinculoId: 'vin_t2', personKey: PERSON_KEY_2 }), contacts: contacts([phone(PHONE_B)]) }));
    await emitMany('t1', c1, 3, 'one');
    await emitMany('t2', c2, 2, 'two');

    const one = await page('t1', null);
    const two = await page('t2', null);

    expect(one.events.map((event) => event.seq)).toEqual(['1', '2', '3']);
    expect(two.events.map((event) => event.seq)).toEqual(['1', '2']);
    expect(one.events.every((event) => event.data.vinculoIds.join() === 'vin_001')).toBe(true);
    expect(two.events.every((event) => event.data.vinculoIds.join() === 'vin_t2')).toBe(true);
    const ids = new Set(one.events.map((event) => event.id));
    expect(two.events.some((event) => ids.has(event.id))).toBe(false);
    // O cursor de um tenant aplicado na fila do outro não vaza nada.
    expect((await page('t2', one.nextCursor)).events).toEqual([]);
    // Contato de um tenant não emite na fila do outro (o vínculo é procurado dentro do tenant).
    expect(await emitContactFeedback({ tenantId: 't2', contactId: c1, drafts: [replied('cross')] })).toBe(0);
    expect(db.feedbackEvents.filter((row) => row.tenantId === 't2')).toHaveLength(2);
  });

  it('o mesmo fato (tipo + ref) em tenants diferentes não colide', async () => {
    const c1 = await handoff('t1');
    const c2 = await handoff('t2', handoffEvent({ contacts: contacts([phone(PHONE_A)]) }));
    expect(await emitContactFeedback({ tenantId: 't1', contactId: c1, drafts: [replied('same')] })).toBe(1);
    expect(await emitContactFeedback({ tenantId: 't2', contactId: c2, drafts: [replied('same')] })).toBe(1);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, type FakeDb } from './fake-prisma';
import { createFakeGraph, graphLead, NOW, seedForm, seedPage } from './helpers';

const state = vi.hoisted(() => ({ prisma: null as unknown }));

vi.mock('../../../../../lib/prisma', () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock('../../../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../../../lib/socket-registry', () => ({ emitToTenant: vi.fn(), emitToTicket: vi.fn() }));
vi.mock('../../connection', () => ({
  getAssetAccessToken: vi.fn(() => 'page-token'),
  getAssetLeadsToken: vi.fn(() => 'page-token'),
  setLeadsReconnectHandler: vi.fn(),
  markAssetIssue: vi.fn(async () => null),
  markAssetActive: vi.fn(async () => null),
}));

import { markAssetIssue } from '../../connection';
import { MetaGraphError } from '../../errors';
import { backfillSince, previewBackfill, runBackfill } from '../backfill';
import { setLeadsGraphClientFactory } from '../graph';
import { handleLeadgenWebhookEvent } from '../index';
import { reconcileSince, runMetaLeadsReconcile, startMetaLeadsReconcileWorker } from '../reconcile-worker';
import { buildTestFieldData, buildTestLeadProgress, createTestLead } from '../test-lead';
import { parseFieldMapping, parseQuestions } from '../mapping';

let db: FakeDb;
let graph: ReturnType<typeof createFakeGraph>;

const lead = (index: number, extra = {}) =>
  graphLead(`lg-${index}`, { full_name: `Pessoa ${index}`, phone_number: `+55119777700${String(index).padStart(2, '0')}` }, extra);

const asset = () => db.metaAssets[0] as never;
const form = () => db.metaLeadForms[0] as never;

beforeEach(() => {
  db = createFakeDb();
  state.prisma = createFakePrisma(db);
  graph = createFakeGraph();
  setLeadsGraphClientFactory(() => graph.client);
  seedPage(db);
  vi.clearAllMocks();
});

afterEach(() => {
  setLeadsGraphClientFactory(null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('importação de 90 dias', () => {
  it('prévia conta os leads desde 90 dias atrás', async () => {
    seedForm(db);
    graph.setFormLeads('form-1', [lead(1), lead(2), lead(3)]);
    await expect(previewBackfill(form(), asset(), { now: NOW })).resolves.toEqual({ available: 3, since: backfillSince(NOW).toISOString() });
    const [, options] = graph.paginate.mock.calls[0]! as [string, { query: Record<string, unknown> }];
    expect(JSON.parse(options.query.filtering as string)).toEqual([
      { field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(backfillSince(NOW).getTime() / 1000) },
    ]);
    expect(options.query.fields).toBe('id');
  });

  it('importa com as respostas (sem ler um a um), é idempotente e marca backfilledAt', async () => {
    seedForm(db);
    graph.addLead(lead(1));
    // lg-1 já chegou pelo webhook.
    await handleLeadgenWebhookEvent({ tenantId: 't1', pageId: 'page-1', leadgenId: 'lg-1', formId: 'form-1', adId: null, adgroupId: null, createdTime: null });
    graph.setFormLeads('form-1', [lead(1), lead(2), lead(3)]);

    const first = await runBackfill(form(), asset(), { now: NOW });
    expect(first).toMatchObject({ found: 3, enqueued: 2, summary: expect.objectContaining({ processed: 2 }) });
    const second = await runBackfill(form(), asset(), { now: NOW });
    expect(second).toMatchObject({ found: 3, enqueued: 0 });

    expect(db.metaLeadIntakes).toHaveLength(3);
    expect(db.metaLeadIntakes.filter((intake) => intake.source === 'backfill')).toHaveLength(2);
    expect(db.metaLeadIntakes.every((intake) => intake.status === 'PROCESSED')).toBe(true);
    expect(db.contacts).toHaveLength(3);
    expect(db.leads).toHaveLength(3);
    // Só o lead do webhook foi lido individualmente.
    expect(graph.request).toHaveBeenCalledTimes(1);
    expect(db.metaLeadForms[0]!.backfilledAt).toBeInstanceOf(Date);
  });

  it('formulário desligado: importa e deixa esperando', async () => {
    seedForm(db, { enabled: false });
    graph.setFormLeads('form-1', [lead(1)]);
    await runBackfill(form(), asset(), { now: NOW });
    expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PENDING', errorCode: 'FORM_DISABLED', source: 'backfill' });
  });
});

describe('reconciliação', () => {
  it('sem configuração da Meta não faz nada', async () => {
    vi.stubEnv('META_APP_ID', '');
    vi.stubEnv('META_APP_SECRET', '');
    seedForm(db);
    await expect(runMetaLeadsReconcile({ now: NOW })).resolves.toBeNull();
    expect(graph.paginate).not.toHaveBeenCalled();
  });

  it('enfileira o que o webhook perdeu e tenta de novo os que falharam (até 10 vezes)', async () => {
    vi.stubEnv('META_APP_ID', 'app');
    vi.stubEnv('META_APP_SECRET', 'secret');
    const lastLeadAt = new Date('2026-11-30T08:00:00.000Z');
    seedForm(db, { lastLeadAt });
    seedForm(db, { formId: 'form-off', enabled: false });
    db.metaLeadIntakes.push(
      { id: 'i-failed', tenantId: 't1', leadgenId: 'lg-failed', formId: 'form-1', pageId: 'page-1', source: 'webhook', submittedAt: NOW, status: 'FAILED', errorCode: 'LEADS_ACCESS_BLOCKED', attempts: 3, answers: null, isTest: false, createdAt: NOW },
      { id: 'i-gave-up', tenantId: 't1', leadgenId: 'lg-gave-up', formId: 'form-1', pageId: 'page-1', source: 'webhook', submittedAt: NOW, status: 'FAILED', errorCode: 'LEAD_UNAVAILABLE', attempts: 10, answers: null, isTest: false, createdAt: NOW }
    );
    graph.addLead(graphLead('lg-failed', { full_name: 'Falhou Antes', phone_number: '+5511977770099' }));
    graph.setFormLeads('form-1', [lead(1), lead(2)]);

    const summary = await runMetaLeadsReconcile({ now: NOW });

    expect(summary).toMatchObject({ forms: 1, fetched: 2, enqueued: 2, retried: 3 });
    const [path, options] = graph.paginate.mock.calls[0]! as [string, { query: Record<string, unknown> }];
    expect(path).toBe('form-1/leads');
    expect(JSON.parse(options.query.filtering as string)[0].value).toBe(Math.floor(reconcileSince(lastLeadAt, NOW).getTime() / 1000));
    expect(reconcileSince(lastLeadAt, NOW).toISOString()).toBe('2026-11-30T07:00:00.000Z');
    expect(reconcileSince(null, NOW).toISOString()).toBe('2026-11-29T11:00:00.000Z');
    expect(db.metaLeadIntakes.find((intake) => intake.id === 'i-failed')).toMatchObject({ status: 'PROCESSED' });
    expect(db.metaLeadIntakes.find((intake) => intake.id === 'i-gave-up')).toMatchObject({ status: 'FAILED', attempts: 10 });
    expect(db.metaLeadIntakes.filter((intake) => intake.source === 'reconcile')).toHaveLength(2);
    expect(db.contacts).toHaveLength(3);
  });

  it('Página bloqueada para leads: marca o ativo e segue', async () => {
    vi.stubEnv('META_APP_ID', 'app');
    vi.stubEnv('META_APP_SECRET', 'secret');
    seedForm(db);
    graph.failOnce('form-1/leads', new MetaGraphError(403, { code: 10, message: 'Permission denied' }));
    const summary = await runMetaLeadsReconcile({ now: NOW });
    expect(summary).toMatchObject({ errors: 1 });
    expect(markAssetIssue).toHaveBeenCalledWith('asset-1', 'LEADS_ACCESS_BLOCKED', expect.anything());
  });

  it('worker: primeira rodada 2 min após o boot e depois a cada 3h', async () => {
    vi.useFakeTimers();
    vi.stubEnv('META_APP_ID', 'app');
    vi.stubEnv('META_APP_SECRET', 'secret');
    seedForm(db);
    const stop = startMetaLeadsReconcileWorker();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(graph.paginate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(graph.paginate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(graph.paginate).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(graph.paginate).toHaveBeenCalledTimes(2);
  });
});

describe('lead de teste', () => {
  it('cria na Meta com dados falsos, processa mesmo com o formulário desligado e mostra as etapas', async () => {
    vi.useFakeTimers();
    seedForm(db, { enabled: false, ownerStrategy: 'UNASSIGNED' });

    const created = await createTestLead(form(), asset(), { now: NOW });
    expect(created).toEqual({ intakeId: expect.any(String), leadgenId: 'test-lead-1' });
    expect(graph.posted[0]!.body).toEqual({
      field_data: [
        { name: 'full_name', values: ['Lead de Teste'] },
        { name: 'phone_number', values: ['+5511900000000'] },
        { name: 'email', values: ['teste@exemplo.com.br'] },
      ],
    });
    expect(db.metaLeadIntakes[0]).toMatchObject({ isTest: true, source: 'test', status: 'PENDING' });

    let progress = await buildTestLeadProgress(form(), 'test-lead-1');
    expect(progress!.steps.map((step) => step.status)).toEqual(['ok', 'pending', 'pending', 'pending']);

    // O webhook não chegou em 20 s: leitura direta.
    graph.addLead(graphLead('test-lead-1', { full_name: 'Lead de Teste', phone_number: '+5511900000000', email: 'teste@exemplo.com.br' }));
    await vi.advanceTimersByTimeAsync(20_000);
    vi.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));

    expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PROCESSED' });
    expect(db.consents).toHaveLength(0);
    expect(db.metaLeadForms[0]).toMatchObject({ leadsCount: 0 });
    progress = await buildTestLeadProgress(form(), 'test-lead-1');
    expect(progress).toMatchObject({
      steps: [
        { id: 'received', status: 'ok' },
        { id: 'read', status: 'ok' },
        { id: 'contact', status: 'ok', label: 'Contato criado' },
        { id: 'assigned', status: 'ok', detail: 'Sem dono, como configurado' },
      ],
      issue: null,
      contactId: db.contacts[0]!.id,
      leadId: db.leads[0]!.id,
    });
  });

  it('Leads Access bloqueado aparece na etapa de leitura', async () => {
    seedForm(db);
    const created = await createTestLead(form(), asset(), { now: NOW, fallbackMs: 60_000 });
    graph.failOnce(created.leadgenId, new MetaGraphError(403, { code: 200, message: 'Permissions error' }));
    await handleLeadgenWebhookEvent({ tenantId: 't1', pageId: 'page-1', leadgenId: created.leadgenId, formId: 'form-1', adId: null, adgroupId: null, createdTime: null });
    const progress = await buildTestLeadProgress(form(), created.leadgenId);
    expect(progress!.steps[1]).toMatchObject({ id: 'read', status: 'error' });
    expect(progress!.issue).toMatchObject({ code: 'LEADS_ACCESS_BLOCKED' });
  });

  it('campos sem valor falso seguro (CPF, nascimento) ficam para a Meta preencher', () => {
    const questions = parseQuestions(db.metaLeadForms[0]?.questions ?? []);
    expect(questions).toEqual([]);
    expect(
      buildTestFieldData(
        [{ key: 'cpf', label: 'CPF', type: 'ID_CPF' }, { key: 'city', label: 'Cidade', type: 'CITY' }],
        parseFieldMapping({ cpf: { target: 'contact.document', origin: 'auto' }, city: { target: 'contact.city', origin: 'auto' } })
      )
    ).toEqual([{ name: 'city', values: ['São Paulo'] }]);
  });
});

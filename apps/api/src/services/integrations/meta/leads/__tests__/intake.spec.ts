import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, createFakePrisma, UniqueViolation, type FakeDb, type FakePrisma } from './fake-prisma';
import { CPF_A, CPF_B, createFakeGraph, graphLead, NOW, seedForm, seedPage } from './helpers';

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

import { emitToTenant } from '../../../../../lib/socket-registry';
import { fingerprintPhone } from '../../../../outreach/phone-hash';
import { markAssetActive, markAssetIssue } from '../../connection';
import { MetaGraphError } from '../../errors';
import { setLeadsGraphClientFactory } from '../graph';
import { handleLeadgenWebhookEvent } from '../index';
import { processFormDisabledIntakes } from '../intake';

let db: FakeDb;
let prisma: FakePrisma;
let graph: ReturnType<typeof createFakeGraph>;

const event = (leadgenId: string, overrides: Record<string, unknown> = {}) => ({
  tenantId: 't1',
  pageId: 'page-1',
  leadgenId,
  formId: 'form-1',
  adId: 'ad-1',
  adgroupId: 'adset-1',
  createdTime: Math.floor(NOW.getTime() / 1000),
  ...overrides,
});

const ANSWERS = {
  full_name: 'Maria da Silva',
  phone_number: '+55 11 98888-7777',
  email: 'Maria@Exemplo.com',
  cpf: '529.982.247-25',
  nb: '1234567890',
  data_nasc: '21/03/1958',
};

const seedContact = (overrides: Record<string, unknown>) => {
  const contact = {
    id: `c-${db.contacts.length + 1}`,
    tenantId: 't1',
    fullName: 'Contato',
    displayName: 'Contato',
    firstName: null,
    lastName: null,
    primaryPhone: null,
    primaryEmail: null,
    document: null,
    birthDate: null,
    ownerId: null,
    customFields: {},
    metadata: {},
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
  db.contacts.push(contact);
  return contact;
};

beforeEach(() => {
  db = createFakeDb();
  prisma = createFakePrisma(db);
  state.prisma = prisma;
  graph = createFakeGraph();
  setLeadsGraphClientFactory(() => graph.client);
  seedPage(db);
  vi.clearAllMocks();
});

afterEach(() => {
  setLeadsGraphClientFactory(null);
});

describe('handleLeadgenWebhookEvent', () => {
  it('cria contato, telefone, e-mail, lead, atividade e consentimento; avisa o tenant', async () => {
    seedForm(db);
    graph.addLead(graphLead('lg-1', ANSWERS));

    await handleLeadgenWebhookEvent(event('lg-1'));

    expect(graph.request).toHaveBeenCalledWith('lg-1', expect.objectContaining({ accessToken: 'page-token' }));
    expect(db.contacts).toHaveLength(1);
    const contact = db.contacts[0]!;
    expect(contact).toMatchObject({
      fullName: 'Maria da Silva',
      primaryPhone: '+5511988887777',
      primaryEmail: 'maria@exemplo.com',
      document: CPF_A,
      source: 'CAMPAIGN',
    });
    expect((contact.birthDate as Date).toISOString().slice(0, 10)).toBe('1958-03-21');
    expect(db.contactPhones).toEqual([expect.objectContaining({ contactId: contact.id, phoneNumber: '+5511988887777', isPrimary: true })]);
    expect(db.contactEmails).toEqual([expect.objectContaining({ contactId: contact.id, email: 'maria@exemplo.com', isPrimary: true })]);

    const lead = db.leads[0]!;
    expect(lead).toMatchObject({ contactId: contact.id, source: 'PAID_ADS', stage: 'novo', tags: ['inss', 'lead-ads'], userId: null });
    const custom = lead.customFields as Record<string, any>;
    expect(custom.benefitNumber).toBe('1234567890');
    expect(custom.metaLeadAds).toMatchObject({
      formId: 'form-1',
      formName: 'Consignado INSS',
      leadgenId: 'lg-1',
      adId: 'ad-1',
      adName: 'Anúncio INSS',
      campaignId: 'camp-1',
      campaignName: 'Campanha Novembro',
      platform: 'fb',
      submittedAt: '2026-11-30T11:00:00.000Z',
      history: [],
    });
    expect(custom.metaLeadAds.answers).toContainEqual({ key: 'cpf', label: 'Qual é o seu CPF?', value: '529.982.247-25' });

    expect(db.leadActivities).toEqual([
      expect.objectContaining({ leadId: lead.id, type: 'CREATED', title: 'Lead recebido do formulário Consignado INSS' }),
    ]);

    const fingerprint = fingerprintPhone('+5511988887777')!;
    expect(db.consents).toEqual([
      expect.objectContaining({
        contactId: contact.id,
        legalBasis: 'CONSENT',
        sourceType: 'INBOUND',
        source: 'meta_lead_ads:form-1',
        consentVersion: 'form-1',
        evidenceUrl: null,
        phoneHash: fingerprint.hash,
        phoneLast4: '7777',
      }),
    ]);
    expect((db.consents[0]!.collectedAt as Date).toISOString()).toBe('2026-11-30T11:00:00.000Z');
    expect(db.consents[0]!.consentText).toContain('Consignado INSS');
    expect(db.consents[0]!.consentText).toContain('aceito_contato: marcada');

    expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PROCESSED', contactId: contact.id, leadId: lead.id, matchedExisting: false, attempts: 1 });
    expect(db.metaLeadForms[0]).toMatchObject({ leadsCount: 1 });
    expect((db.metaLeadForms[0]!.lastLeadAt as Date).toISOString()).toBe('2026-11-30T11:00:00.000Z');
    expect(emitToTenant).toHaveBeenCalledWith('t1', 'leads.updated', expect.objectContaining({ lead: expect.objectContaining({ id: lead.id }) }));
  });

  it('é idempotente: o mesmo leadgen repetido não cria nada de novo nem lê de novo', async () => {
    seedForm(db);
    graph.addLead(graphLead('lg-1', ANSWERS));
    await handleLeadgenWebhookEvent(event('lg-1'));
    await handleLeadgenWebhookEvent(event('lg-1'));
    expect(graph.request).toHaveBeenCalledTimes(1);
    expect(db.metaLeadIntakes).toHaveLength(1);
    expect(db.contacts).toHaveLength(1);
    expect(db.leadActivities).toHaveLength(1);
    expect(db.metaLeadForms[0]).toMatchObject({ leadsCount: 1 });
  });

  it('lead orgânico entra como SOCIAL_MEDIA; sem recordConsent não grava consentimento', async () => {
    seedForm(db, { recordConsent: false });
    graph.addLead(graphLead('lg-1', ANSWERS, { is_organic: true, platform: 'ig' }));
    await handleLeadgenWebhookEvent(event('lg-1'));
    expect(db.leads[0]).toMatchObject({ source: 'SOCIAL_MEDIA' });
    expect(db.consents).toHaveLength(0);
  });

  describe('deduplicação', () => {
    it('CPF vence telefone: o contato com o CPF é o escolhido e o telefone de outro contato não é movido', async () => {
      seedForm(db);
      const byCpf = seedContact({ document: '529.982.247-25', fullName: 'Maria S.' });
      const byPhone = seedContact({ primaryPhone: '+5511988887777' });
      db.contactPhones.push({ id: 'p1', tenantId: 't1', contactId: byPhone.id, phoneNumber: '+5511988887777', isPrimary: true });
      graph.addLead(graphLead('lg-1', ANSWERS));

      await handleLeadgenWebhookEvent(event('lg-1'));

      expect(db.contacts).toHaveLength(2);
      expect(db.leads[0]).toMatchObject({ contactId: byCpf.id });
      expect(db.metaLeadIntakes[0]).toMatchObject({ contactId: byCpf.id, matchedExisting: true });
      expect(db.contactPhones.filter((row) => row.phoneNumber === '+5511988887777')).toHaveLength(1);
      expect(db.contactPhones[0]).toMatchObject({ contactId: byPhone.id });
      expect(db.leadActivities[0]!.metadata).toMatchObject({ matchedBy: 'document', phoneOwnedByOtherContact: true });
    });

    it('telefone vence e-mail (inclusive gravado sem o nono dígito)', async () => {
      seedForm(db);
      const byEmail = seedContact({ primaryEmail: 'maria@exemplo.com' });
      const byPhone = seedContact({ primaryPhone: '551188887777' });
      graph.addLead(graphLead('lg-1', { ...ANSWERS, cpf: '' }));

      await handleLeadgenWebhookEvent(event('lg-1'));

      expect(db.leads[0]).toMatchObject({ contactId: byPhone.id });
      expect(db.leadActivities[0]!.metadata).toMatchObject({ matchedBy: 'phone' });
      // O e-mail é de outro contato: não é movido nem duplicado.
      expect(db.contacts.find((row) => row.id === byPhone.id)!.primaryEmail).toBeNull();
      expect(db.contacts.find((row) => row.id === byEmail.id)!.primaryEmail).toBe('maria@exemplo.com');
    });

    it('e-mail como último critério', async () => {
      seedForm(db);
      const byEmail = seedContact({ primaryEmail: 'maria@exemplo.com' });
      graph.addLead(graphLead('lg-1', { ...ANSWERS, cpf: '', phone_number: '' }));
      await handleLeadgenWebhookEvent(event('lg-1'));
      expect(db.leads[0]).toMatchObject({ contactId: byEmail.id });
    });

    it('contato existente: só completa campos vazios, nunca sobrescreve, mantém o dono e registra novo envio', async () => {
      seedForm(db, { ownerStrategy: 'FIXED', ownerId: 'u-novo' });
      db.users.push({ id: 'u-novo', tenantId: 't1', name: 'Nova', isActive: true }, { id: 'u-dono', tenantId: 't1', name: 'Dono', isActive: true });
      const existing = seedContact({
        fullName: 'Maria Aparecida',
        primaryPhone: '+5511988887777',
        primaryEmail: 'outra@exemplo.com',
        ownerId: 'u-dono',
        customFields: { origem: 'indicação' },
      });
      db.contactPhones.push({ id: 'p1', tenantId: 't1', contactId: existing.id, phoneNumber: '+5511988887777', isPrimary: true });
      db.leads.push({
        id: 'lead-1',
        tenantId: 't1',
        contactId: existing.id,
        source: 'WHATSAPP',
        stage: 'proposta',
        status: 'QUALIFIED',
        userId: 'u-dono',
        tags: ['vip'],
        customFields: {
          benefitNumber: '999',
          metaLeadAds: { leadgenId: 'lg-0', formId: 'form-1', submittedAt: '2026-10-01T00:00:00.000Z', answers: [] },
        },
        createdAt: NOW,
        updatedAt: NOW,
      });
      graph.addLead(graphLead('lg-1', { ...ANSWERS, cpf: '' }));

      await handleLeadgenWebhookEvent(event('lg-1'));

      const contact = db.contacts[0]!;
      expect(contact).toMatchObject({ fullName: 'Maria Aparecida', primaryEmail: 'outra@exemplo.com', ownerId: 'u-dono' });
      expect((contact.birthDate as Date).toISOString().slice(0, 10)).toBe('1958-03-21');
      expect(contact.customFields).toEqual({ origem: 'indicação' });
      // E-mail novo entra como secundário.
      expect(db.contactEmails).toEqual([expect.objectContaining({ email: 'maria@exemplo.com', isPrimary: false })]);

      expect(db.leads).toHaveLength(1);
      const lead = db.leads[0]!;
      expect(lead).toMatchObject({ source: 'WHATSAPP', stage: 'proposta', userId: 'u-dono', tags: ['vip', 'inss', 'lead-ads'] });
      const custom = lead.customFields as Record<string, any>;
      expect(custom.benefitNumber).toBe('999');
      expect(custom.metaLeadAds.leadgenId).toBe('lg-1');
      expect(custom.metaLeadAds.history).toEqual([expect.objectContaining({ leadgenId: 'lg-0' })]);
      expect(db.leadActivities).toEqual([expect.objectContaining({ type: 'NOTE_ADDED', title: 'Novo envio do formulário Consignado INSS' })]);
      expect(db.metaLeadIntakes[0]).toMatchObject({ matchedExisting: true });
    });

    it('CPF inválido é guardado para revisão e não serve para deduplicar', async () => {
      seedForm(db);
      seedContact({ document: '12345678900' });
      graph.addLead(graphLead('lg-1', { ...ANSWERS, cpf: '123.456.789-00' }));
      await handleLeadgenWebhookEvent(event('lg-1'));
      expect(db.contacts).toHaveLength(2);
      const created = db.contacts[1]!;
      expect(created.document).toBeNull();
      expect(created.customFields).toMatchObject({ cpfInvalido: true, cpfInformado: '12345678900' });
    });

    it('corrida: outro cadastro do mesmo telefone confirma antes → refaz e usa o contato que nasceu', async () => {
      seedForm(db);
      graph.addLead(graphLead('lg-1', { ...ANSWERS, cpf: CPF_B }));
      const competitor = {
        id: 'c-whatsapp',
        tenantId: 't1',
        fullName: '+5511988887777',
        primaryPhone: '+5511988887777',
        primaryEmail: null,
        document: null,
        birthDate: null,
        ownerId: null,
        customFields: {},
        createdAt: NOW,
      };
      prisma.beforeNext('contact', 'create', () => {
        prisma.afterNextRollback(() => db.contacts.push(competitor));
        throw new UniqueViolation({ target: ['tenantId', 'primaryPhone'] });
      });

      await handleLeadgenWebhookEvent(event('lg-1'));

      expect(db.contacts).toHaveLength(1);
      expect(db.contacts[0]).toMatchObject({ id: 'c-whatsapp', fullName: 'Maria da Silva', document: CPF_B });
      expect(db.leads).toEqual([expect.objectContaining({ contactId: 'c-whatsapp' })]);
      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PROCESSED', matchedExisting: true });
    });
  });

  describe('dono', () => {
    const seedQueue = () => {
      db.users.push(
        { id: 'u-b', tenantId: 't1', name: 'B', isActive: true },
        { id: 'u-a', tenantId: 't1', name: 'A', isActive: true },
        { id: 'u-inativo', tenantId: 't1', name: 'I', isActive: false },
        { id: 'u-outro-tenant', tenantId: 't2', name: 'X', isActive: true }
      );
      for (const userId of ['u-a', 'u-b', 'u-inativo', 'u-outro-tenant']) db.userQueues.push({ id: `uq-${userId}`, userId, queueId: 'q1' });
    };

    it('round-robin entre os usuários ativos da fila, com cursor persistido', async () => {
      seedQueue();
      seedForm(db, { ownerStrategy: 'ROUND_ROBIN', queueId: 'q1' });
      for (let index = 1; index <= 3; index += 1) {
        graph.addLead(graphLead(`lg-${index}`, { full_name: `Pessoa ${index}`, phone_number: `+55119888800${index.toString().padStart(2, '0')}` }));
        await handleLeadgenWebhookEvent(event(`lg-${index}`));
      }
      expect(db.leads.map((lead) => lead.userId)).toEqual(['u-a', 'u-b', 'u-a']);
      expect(db.contacts.map((contact) => contact.ownerId)).toEqual(['u-a', 'u-b', 'u-a']);
      expect(db.integrationStates).toEqual([expect.objectContaining({ key: 'meta.leads.rr.form-1', value: { lastUserId: 'u-a' } })]);
    });

    it('sem fila no formulário usa a fila da Página', async () => {
      db.metaAssets[0]!.queueId = 'q1';
      seedQueue();
      seedForm(db, { ownerStrategy: 'ROUND_ROBIN' });
      graph.addLead(graphLead('lg-1', ANSWERS));
      await handleLeadgenWebhookEvent(event('lg-1'));
      expect(db.leads[0]).toMatchObject({ userId: 'u-a' });
    });

    it('FIXED com usuário inativo e UNASSIGNED deixam sem dono', async () => {
      db.users.push({ id: 'u-x', tenantId: 't1', name: 'X', isActive: false });
      seedForm(db, { ownerStrategy: 'FIXED', ownerId: 'u-x' });
      graph.addLead(graphLead('lg-1', ANSWERS));
      await handleLeadgenWebhookEvent(event('lg-1'));
      expect(db.leads[0]).toMatchObject({ userId: null });
      expect(db.leadActivities[0]!.metadata).toMatchObject({ ownerStrategy: 'FIXED', ownerReason: 'NO_ELIGIBLE_USER' });
    });
  });

  describe('erros da Meta', () => {
    it('permissão (Leads Access) → FAILED, problema no ativo, sem relançar', async () => {
      seedForm(db);
      graph.failOnce('lg-1', new MetaGraphError(403, { code: 200, message: 'Permissions error' }, 'leadgen'));

      await expect(handleLeadgenWebhookEvent(event('lg-1'))).resolves.toBeUndefined();

      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'FAILED', errorCode: 'LEADS_ACCESS_BLOCKED' });
      expect(markAssetIssue).toHaveBeenCalledWith('asset-1', 'LEADS_ACCESS_BLOCKED', expect.anything());
      expect(db.contacts).toHaveLength(0);
    });

    it('erro transitório relança para o worker do webhook refazer; na volta processa e libera o ativo', async () => {
      seedForm(db);
      db.metaAssets[0]!.status = 'NEEDS_ATTENTION';
      db.metaAssets[0]!.statusCode = 'LEADS_ACCESS_BLOCKED';
      graph.addLead(graphLead('lg-1', ANSWERS));
      graph.failOnce('lg-1', new MetaGraphError(500, { code: 2, message: 'Service temporarily unavailable' }, 'leadgen'));

      await expect(handleLeadgenWebhookEvent(event('lg-1'))).rejects.toBeInstanceOf(MetaGraphError);
      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PENDING', errorCode: 'META_TEMPORARY' });

      await handleLeadgenWebhookEvent(event('lg-1'));
      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PROCESSED', errorCode: null, attempts: 2 });
      expect(markAssetActive).toHaveBeenCalledWith('asset-1');
    });
  });

  describe('formulário desligado', () => {
    it('guarda o lead (lido) como PENDING e processa quando o formulário é ligado', async () => {
      seedForm(db, { enabled: false });
      graph.addLead(graphLead('lg-1', ANSWERS));

      await handleLeadgenWebhookEvent(event('lg-1'));
      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PENDING', errorCode: 'FORM_DISABLED' });
      expect(db.metaLeadIntakes[0]!.answers).toBeTruthy();
      expect(db.contacts).toHaveLength(0);

      db.metaLeadForms[0]!.enabled = true;
      const summary = await processFormDisabledIntakes('t1', 'form-1');

      expect(summary.processed).toBe(1);
      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PROCESSED', errorCode: null });
      expect(db.contacts).toHaveLength(1);
      expect(graph.request).toHaveBeenCalledTimes(1);
    });

    it('formulário desconhecido: sincroniza a Página e cria o formulário desligado', async () => {
      graph.setForms([{ id: 'form-9', name: 'Novo formulário', status: 'ACTIVE', locale: 'pt_BR', leads_count: 4, questions: [{ key: 'full_name', label: 'Nome', type: 'FULL_NAME' }] }]);
      graph.addLead(graphLead('lg-9', ANSWERS, { form_id: 'form-9' }));

      await handleLeadgenWebhookEvent(event('lg-9', { formId: 'form-9' }));

      expect(db.metaLeadForms).toEqual([
        expect.objectContaining({ formId: 'form-9', name: 'Novo formulário', enabled: false, leadsCount: 4, fieldMapping: { full_name: { target: 'contact.fullName', origin: 'auto' } } }),
      ]);
      expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'PENDING', errorCode: 'FORM_DISABLED' });
    });
  });

  it('página sem ativo conectado → FAILED/ASSET_NOT_FOUND', async () => {
    db.metaAssets.splice(0);
    await handleLeadgenWebhookEvent(event('lg-1'));
    expect(db.metaLeadIntakes[0]).toMatchObject({ status: 'FAILED', errorCode: 'ASSET_NOT_FOUND' });
  });
});

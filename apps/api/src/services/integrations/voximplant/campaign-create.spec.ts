import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fingerprintPhone } from '../../outreach/phone-hash';
import { HandledError } from '../../../utils/http-validation';

const db = vi.hoisted(() => ({
  suppressions: [] as Array<{ phoneHash: string; reason: string; expiresAt: Date | null }>,
  contacts: [] as unknown[],
  consents: [] as unknown[],
  campaignUpserts: [] as unknown[],
  expire: vi.fn(async () => ({ applied: false, primaryPhoneRemoved: false })),
  legitimateInterest: true,
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: {
    suppressionEntry: {
      findMany: vi.fn(async ({ where }: { where: { phoneHash: { in: string[] } } }) =>
        db.suppressions.filter((entry) => where.phoneHash.in.includes(entry.phoneHash))),
    },
    contact: { findMany: vi.fn(async () => db.contacts) },
    contactConsent: { findMany: vi.fn(async () => db.consents) },
    voximplantCampaign: { upsert: vi.fn(async (args: unknown) => db.campaignUpserts.push(args)) },
  },
}));
vi.mock('../margens/contact-expiry', () => ({ expireContactChannelsIfDue: db.expire }));
vi.mock('../../outreach/settings', () => ({
  loadOutreachSettings: vi.fn(async () => ({ legalBasis: { legitimateInterest: { enabled: db.legitimateInterest } } })),
}));
vi.mock('../../../config/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import { audienceTable, resolveAudience } from './audience';
import { createVoxCampaign, voxDate, type CampaignDraft } from './campaign-create';

const NOW = new Date('2026-12-11T15:00:00Z');
const hash = (phone: string) => fingerprintPhone(phone)!.hash;

const rowsSource = {
  type: 'rows' as const,
  phoneColumn: 'Telefone',
  variables: [{ column: 'Nome', name: 'first_name' }, { column: 'Saque', name: 'saque' }],
  rows: [
    { Telefone: '(85) 99101-6749', Nome: 'Ana', Saque: 'R$ 3.317,30' },
    { Telefone: '85991016749', Nome: 'Ana de novo', Saque: '' },
    { Telefone: '', Nome: 'Sem telefone', Saque: '' },
    { Telefone: '1234', Nome: 'Inválido', Saque: '' },
    { Telefone: '11 98888-7777', Nome: 'Saiu', Saque: '' },
    { Telefone: '+55 21 97777-6666', Nome: 'Bruno; "Jr"', Saque: 'R$ 10,00' },
  ],
};

function fakeClient(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    // Como na conta real: 5 linhas e nenhuma "livre" para o discador novo; o modelo antigo cria mesmo assim.
    getAccount: vi.fn(async () => ({ currency: 'USD', balance: 10, lines: { max: 5, available: 0 } })),
    createLegacyCampaign: vi.fn(async () => ({ id: 901, status: 'draft', timezone: 'UTC' })),
    updateLegacyCampaign: vi.fn(async () => undefined),
    uploadLegacyCallList: vi.fn(async () => ({ listId: 77 })),
    legacyMatchData: vi.fn(async () => ({ headers: ['phone', 'first_name', 'saque', 'saque_extenso'], keys: ['phone', 'first_name', 'convenio', 'UTC'] })),
    setLegacyMatchedProperties: vi.fn(async () => undefined),
    prepareLegacyCampaign: vi.fn(async () => [] as Array<{ message: string }>),
    startLegacyCampaign: vi.fn(async () => ({ status: 'started' })),
    deleteLegacyCampaign: vi.fn(async () => undefined),
    ...overrides,
  };
}

const draft = (overrides: Partial<CampaignDraft> = {}): CampaignDraft => ({
  revision: '00000000-0000-4000-8000-000000000001', title: 'Paraipaba dezembro', scenarioId: 3051, phoneNumberId: 385,
  maxLines: 2, workingTime: { start: '09:00', end: '18:00' }, attempts: { max: 3, intervalMinutes: 120 },
  launch: { mode: 'now' }, source: rowsSource, ...overrides,
});

describe('público da campanha', () => {
  beforeEach(() => {
    db.suppressions = [{ phoneHash: hash('5511988887777'), reason: 'OPT_OUT', expiresAt: null }];
    db.contacts = [];
    db.consents = [];
    db.campaignUpserts = [];
    db.legitimateInterest = true;
    vi.clearAllMocks();
  });

  it('planilha: normaliza telefones, conta cada exclusão e monta a tabela enviada à Vox', async () => {
    const result = await resolveAudience('t1', rowsSource, NOW);
    expect(result.counts).toEqual({
      total: 6, eligible: 2, excluded: { DUPLICATE: 1, NO_PHONE: 1, INVALID_PHONE: 1, OPT_OUT: 1 },
    });
    expect(result.contacts.map((contact) => contact.phone)).toEqual(['5585991016749', '5521977776666']);
    expect(audienceTable(result)).toEqual([
      ['phone', 'first_name', 'saque', 'saque_extenso'],
      ['5585991016749', 'Ana', 'R$ 3.317,30', 'três mil trezentos e dezessete reais e trinta centavos'],
      ['5521977776666', 'Bruno; "Jr"', 'R$ 10,00', 'dez reais'],
    ]);
    expect(result.variables).toEqual(['first_name', 'saque', 'saque_extenso']);
  });

  it('leads do CRM: aplica base legal, INSS, bloqueio e falecimento, e monta as variáveis do Margens', async () => {
    const base = { isBlocked: false, deceasedAt: null, isInssBeneficiary: false, inssBenefitGrantedAt: null, firstName: null };
    const vinculo = {
      convenioName: 'Prefeitura de Paraipaba', matricula: '1220179', contactsExpiresAt: null, contactsExpiredAt: null,
      margins: [{ product: 'BENEFIT_WITHDRAWAL', availableCents: 331730 }, { product: 'PAYROLL_LOAN', availableCents: 12000 }],
    };
    db.contacts = [
      { ...base, id: 'c1', fullName: 'ANTONIO CARLOS', primaryPhone: '5585991000001', vinculos: [vinculo] },
      { ...base, id: 'c2', fullName: 'Sem Base', primaryPhone: '5585991000002', vinculos: [vinculo] },
      { ...base, id: 'c3', fullName: 'Bloqueado', primaryPhone: '5585991000003', isBlocked: true, vinculos: [] },
      { ...base, id: 'c4', fullName: 'Inss', primaryPhone: '5585991000004', isInssBeneficiary: true, inssBenefitGrantedAt: new Date('2026-01-01'), vinculos: [] },
      { ...base, id: 'c5', fullName: 'Falecido', primaryPhone: '5585991000005', deceasedAt: new Date('2026-01-01'), vinculos: [] },
    ];
    const legitimate = (contactId: string, phone: string) => ({
      id: `li-${contactId}`, contactId, legalBasis: 'LEGITIMATE_INTEREST', sourceType: 'PARTNER',
      consentVersion: 'margens:legitimate-interest:v1', recordedById: null, phoneHash: hash(phone), revokedAt: null,
    });
    db.consents = [legitimate('c1', '5585991000001'), legitimate('c4', '5585991000004')];

    const result = await resolveAudience('t1', { type: 'crm', convenios: ['paraipaba'] }, NOW);
    expect(result.counts).toEqual({
      total: 5, eligible: 1, excluded: { NO_LEGAL_BASIS: 1, BLOCKED: 1, INSS_RESTRICTED: 1, DECEASED: 1 },
    });
    expect(result.contacts).toEqual([{
      phone: '5585991000001',
      variables: {
        first_name: 'Antonio', nome: 'ANTONIO CARLOS', convenio: 'Prefeitura de Paraipaba', matricula: '1220179',
        saque: 'R$ 3.317,30', saque_extenso: 'três mil trezentos e dezessete reais e trinta centavos',
        margem: 'R$ 120,00', margem_extenso: 'cento e vinte reais',
      },
    }]);

    db.legitimateInterest = false;
    const disabled = await resolveAudience('t1', { type: 'crm' }, NOW);
    expect(disabled.counts.excluded.NO_LEGAL_BASIS).toBe(3);
  });
});

describe('criação da campanha na Vox', () => {
  beforeEach(() => {
    db.suppressions = [];
    db.campaignUpserts = [];
    vi.clearAllMocks();
  });

  it('cria no modelo antigo mesmo sem linha "livre", envia a planilha, mapeia telefone, variáveis e fuso, e inicia', async () => {
    const client = fakeClient();
    const result = await createVoxCampaign(client as never, 't1', draft(), NOW);

    expect(result).toEqual({
      campaign: { id: 901, family: 'automated', status: 'started' },
      audience: expect.objectContaining({ eligible: 3 }),
      skippedVariables: ['saque'],
      warnings: [],
    });
    expect(client.createLegacyCampaign).toHaveBeenCalledWith({
      title: 'Paraipaba dezembro', scenario_id: '3051', phone_number_id: '385', max_lines: '2', max_attempts: '3', interval: '120',
      time_start: '09:00:00', time_end: '18:00:00', region_enabled: '0',
    });
    const [campaignId, xlsx] = client.uploadLegacyCallList.mock.calls[0] as unknown as [number, Buffer];
    expect(campaignId).toBe(901);
    expect(Buffer.from(xlsx).subarray(0, 2).toString()).toBe('PK');
    // "saque" não é variável do roteiro: a coluna vai, mas fica ignorada, e a resposta avisa. A versão por extenso foi
    // criada pelo LeadEngine e também fica de fora, sem aviso.
    expect(client.setLegacyMatchedProperties).toHaveBeenCalledWith(77, [
      { key: 'phone', value: 0, fromXLS: true, label: '', skip: false },
      { key: 'first_name', value: 1, fromXLS: true, label: '', skip: false },
      { key: '', value: 2, fromXLS: true, label: '', skip: true },
      { key: '', value: 3, fromXLS: true, label: '', skip: true },
      { key: 'UTC', value: 'America/Sao_Paulo', fromXLS: false, label: '', skip: false },
    ]);
    expect(client.startLegacyCampaign).toHaveBeenCalledWith(901, 77);
    expect(db.campaignUpserts).toEqual([expect.objectContaining({ where: { tenantId_family_id: { tenantId: 't1', family: 'automated', id: 901 } } })]);
  });

  it('rascunho não inicia; agendada manda a data de início no fuso da campanha', async () => {
    const client = fakeClient();
    await createVoxCampaign(client as never, 't1', draft({ launch: { mode: 'draft' } }), NOW);
    expect(client.startLegacyCampaign).not.toHaveBeenCalled();
    expect(client.updateLegacyCampaign).not.toHaveBeenCalled();

    const paulista = fakeClient({ createLegacyCampaign: vi.fn(async () => ({ id: 902, status: 'draft', timezone: 'America/Sao_Paulo' })) });
    await createVoxCampaign(paulista as never, 't1', draft({ launch: { mode: 'schedule', at: '2026-12-12T13:00:00.000Z' } }), NOW);
    expect(paulista.createLegacyCampaign).toHaveBeenCalledWith(expect.objectContaining({ date_start: '2026-12-12 13:00:00' }));
    expect(paulista.updateLegacyCampaign).toHaveBeenCalledWith(902, expect.objectContaining({ date_start: '2026-12-12 10:00:00' }));
    expect(paulista.startLegacyCampaign).toHaveBeenCalledWith(902, 77);
    expect(voxDate(new Date('2026-12-12T13:00:00Z'), 'Fuso/Invalido')).toBe('2026-12-12 13:00:00');
  });

  it('recusa mais linhas do que a conta tem, e apaga a campanha se o envio de contatos falhar', async () => {
    const small = fakeClient({ getAccount: vi.fn(async () => ({ currency: 'USD', balance: 1, lines: { max: 1, available: 0 } })) });
    await expect(createVoxCampaign(small as never, 't1', draft(), NOW)).rejects.toMatchObject({ code: 'VOX_TOO_MANY_LINES' });
    expect(small.createLegacyCampaign).not.toHaveBeenCalled();

    const failing = fakeClient({ uploadLegacyCallList: vi.fn(async () => { throw new HandledError({ status: 504, code: 'VOX_TIMEOUT', message: 'demorou' }); }) });
    await expect(createVoxCampaign(failing as never, 't1', draft(), NOW))
      .rejects.toMatchObject({ code: 'VOX_TIMEOUT', details: { step: 'contacts', campaignId: null } });
    expect(failing.deleteLegacyCampaign).toHaveBeenCalledWith(901);
  });

  it('mantém o rascunho e repassa o motivo quando a Vox recusa o início', async () => {
    const client = fakeClient({ startLegacyCampaign: vi.fn(async () => {
      throw new HandledError({
        status: 409, code: 'VOX_CAMPAIGN_NOT_READY', message: 'O número que faz as ligações não tem transferência configurada na Vox.',
        details: { voxCode: 781, voxMessage: 'Phone number without redirection' },
      });
    }) });
    await expect(createVoxCampaign(client as never, 't1', draft(), NOW)).rejects.toMatchObject({
      code: 'VOX_CAMPAIGN_NOT_READY',
      message: 'O número que faz as ligações não tem transferência configurada na Vox. A campanha ficou salva como rascunho na Vox.',
      details: { step: 'launch', campaignId: 901, voxCode: 781, voxMessage: 'Phone number without redirection' },
    });
    expect(client.deleteLegacyCampaign).not.toHaveBeenCalled();
  });

  it('rascunho já avisa o que impediria iniciar, sem discar', async () => {
    const client = fakeClient({ prepareLegacyCampaign: vi.fn(async () => [{ message: 'Número sem transferência.' }]) });
    const result = await createVoxCampaign(client as never, 't1', draft({ launch: { mode: 'draft' } }), NOW);
    expect(result.warnings).toEqual(['Número sem transferência.']);
    expect(client.prepareLegacyCampaign).toHaveBeenCalledWith(901, 77);
    expect(client.startLegacyCampaign).not.toHaveBeenCalled();
  });
});

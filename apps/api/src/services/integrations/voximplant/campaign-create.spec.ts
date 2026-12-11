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

import { audienceCsv, resolveAudience } from './audience';
import { createVoxCampaign, type CampaignDraft } from './campaign-create';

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
    getAccount: vi.fn(async () => ({ currency: 'USD', balance: 10, lines: { max: 5, available: 5 } })),
    createCampaign: vi.fn(async () => ({ id: 901, status: 'draft' })),
    uploadContacts: vi.fn(async () => ({ listId: 77 })),
    matchData: vi.fn(async () => ({ headers: ['phone', 'timezone', 'first_name', 'saque'] })),
    setMatchedProperties: vi.fn(async () => undefined),
    launchCampaign: vi.fn(async () => ({ status: 'ongoing' })),
    publishList: vi.fn(async () => undefined),
    deleteCampaign: vi.fn(async () => undefined),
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

  it('planilha: normaliza telefones, conta cada exclusão e gera o CSV da Vox', async () => {
    const result = await resolveAudience('t1', rowsSource, NOW);
    expect(result.counts).toEqual({
      total: 6, eligible: 2, excluded: { DUPLICATE: 1, NO_PHONE: 1, INVALID_PHONE: 1, OPT_OUT: 1 },
    });
    expect(result.contacts.map((contact) => contact.phone)).toEqual(['5585991016749', '5521977776666']);
    expect(audienceCsv(result).csv).toBe(
      'phone;timezone;first_name;saque\n'
      + '5585991016749;America/Sao_Paulo;Ana;R$ 3.317,30\n'
      + '5521977776666;America/Sao_Paulo;"Bruno; ""Jr""";R$ 10,00\n',
    );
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
        saque: 'R$ 3.317,30', margem: 'R$ 120,00',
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

  it('cria, envia os contatos, mapeia as colunas e só publica a lista depois de iniciar', async () => {
    const client = fakeClient();
    const result = await createVoxCampaign(client as never, 't1', draft(), NOW);

    expect(result).toEqual({ campaign: { id: 901, status: 'ongoing' }, audience: expect.objectContaining({ eligible: 3 }) });
    const [fields] = client.createCampaign.mock.calls[0] as unknown as [Record<string, string>];
    expect(fields).toMatchObject({
      title: 'Paraipaba dezembro', type: 'automated', scenario_id: '3051', max_lines: '2', region: 'south_america',
      working_time: '["09:00","18:00"]', phone_numbers: '{"phone_number_ids":[385]}',
    });
    expect(JSON.parse(fields.dialing_strategy!)).toEqual([expect.objectContaining({ key: 'phone1', max_attempts: 3, interval_min: [120, 120] })]);
    expect(client.setMatchedProperties).toHaveBeenCalledWith(77, [
      { key: 'phone1', label: 'Telefone', value: 0 }, { key: 'timezone', label: 'timezone', value: 1 },
      { key: 'first_name', label: 'first_name', value: 2 }, { key: 'saque', label: 'saque', value: 3 },
    ]);
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0]!;
    expect(order(client.launchCampaign)).toBeLessThan(order(client.publishList));
    expect(client.launchCampaign).toHaveBeenCalledWith(901, 'start');
    expect(db.campaignUpserts).toHaveLength(1);
  });

  it('rascunho não inicia nem publica a lista', async () => {
    const client = fakeClient();
    await createVoxCampaign(client as never, 't1', draft({ launch: { mode: 'draft' } }), NOW);
    expect(client.launchCampaign).not.toHaveBeenCalled();
    expect(client.publishList).not.toHaveBeenCalled();
  });

  it('recusa antes de criar quando faltam linhas, e apaga o rascunho se o envio de contatos falhar', async () => {
    const busy = fakeClient({ getAccount: vi.fn(async () => ({ currency: 'USD', balance: 1, lines: { max: 5, available: 0 } })) });
    await expect(createVoxCampaign(busy as never, 't1', draft(), NOW)).rejects.toMatchObject({ code: 'VOX_NO_LINES' });
    expect(busy.createCampaign).not.toHaveBeenCalled();

    const failing = fakeClient({ uploadContacts: vi.fn(async () => { throw new HandledError({ status: 504, code: 'VOX_TIMEOUT', message: 'demorou' }); }) });
    await expect(createVoxCampaign(failing as never, 't1', draft(), NOW))
      .rejects.toMatchObject({ code: 'VOX_TIMEOUT', details: { step: 'contacts', campaignId: null } });
    expect(failing.deleteCampaign).toHaveBeenCalledWith(901);
  });

  it('mantém o rascunho e avisa quando a Vox recusa o início', async () => {
    const client = fakeClient({ launchCampaign: vi.fn(async () => { throw new HandledError({ status: 409, code: 'VOX_REJECTED', message: 'A Vox não aceitou.' }); }) });
    await expect(createVoxCampaign(client as never, 't1', draft(), NOW)).rejects.toMatchObject({
      code: 'VOX_REJECTED', message: expect.stringContaining('rascunho'), details: { step: 'launch', campaignId: 901 },
    });
    expect(client.deleteCampaign).not.toHaveBeenCalled();
  });
});

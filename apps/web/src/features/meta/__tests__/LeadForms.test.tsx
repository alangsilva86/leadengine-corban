/** @vitest-environment jsdom */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildForm } from './fixtures';
import { renderWithProviders } from './test-utils';

const metaApiMock = vi.hoisted(() => ({
  getMappingSuggestion: vi.fn(),
  updateForm: vi.fn(),
  getBackfillPreview: vi.fn(),
  startBackfill: vi.fn(),
  listIntakes: vi.fn(),
  sendTestLead: vi.fn(),
  getTestLead: vi.fn(),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, metaApi: metaApiMock };
});
vi.mock('@/lib/realtime/useRealtime.js', () => ({ useRealtimeEvent: () => {} }));
vi.mock('@/lib/api.js', () => ({
  API_BASE_URL: '',
  apiGet: vi.fn(() => Promise.resolve({ success: true, data: { items: [{ id: 'q1', name: 'Comercial' }] } })),
}));
vi.mock('@/features/users/hooks/useUsersApi', () => ({
  useUsersQuery: () => ({ data: [{ id: 'u1', name: 'Bruna' }] }),
}));

import LeadFormSheet from '../components/leads/LeadFormSheet';
import TestLeadPanel from '../components/leads/TestLeadPanel';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  Object.values(metaApiMock).forEach((fn) => fn.mockReset());
  metaApiMock.getBackfillPreview.mockResolvedValue({ available: 37, since: '2026-09-01T00:00:00.000Z' });
  metaApiMock.listIntakes.mockResolvedValue([]);
});

describe('LeadFormSheet', () => {
  it('mostra a amostra de cada pergunta, os selos e exige Nome e Telefone para ligar', async () => {
    metaApiMock.getMappingSuggestion.mockResolvedValue({
      fieldMapping: { cpf: { target: 'contact.document', origin: 'suggested' } },
      sample: { full_name: 'Mar••• Silva', cpf: '***.456.789-**' },
    });
    renderWithProviders(<LeadFormSheet form={buildForm()} assetId="asset-page-1" canManage onOpenChange={vi.fn()} />);

    const list = await screen.findByRole('list', { name: 'Perguntas do formulário' });
    await waitFor(() => expect(within(list).getByText('Mar••• Silva')).toBeInTheDocument());
    const cpfRow = list.querySelector('[data-question="cpf"]') as HTMLElement;
    expect(within(cpfRow).getByText('Sugerido')).toBeInTheDocument();
    expect(within(cpfRow).getByRole('combobox', { name: 'Qual é o seu CPF?' })).toHaveValue('contact.document');
    const nameRow = list.querySelector('[data-question="full_name"]') as HTMLElement;
    expect(within(nameRow).getByText('Revisar')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Importar leads dos últimos 90 dias (37 encontrados)' })).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Salvar e ligar' }));
    expect(await screen.findByText('Escolha qual pergunta é o Nome e qual é o Telefone.')).toBeInTheDocument();
    expect(metaApiMock.updateForm).not.toHaveBeenCalled();

    await user.selectOptions(within(nameRow).getByRole('combobox'), 'contact.fullName');
    const phoneRow = list.querySelector('[data-question="phone_number"]') as HTMLElement;
    await user.selectOptions(within(phoneRow).getByRole('combobox'), 'contact.phone');
    metaApiMock.updateForm.mockResolvedValue(buildForm({ enabled: true }));
    await user.click(screen.getByRole('button', { name: 'Salvar e ligar' }));
    await waitFor(() => expect(metaApiMock.updateForm).toHaveBeenCalled());
    const [formId, input] = metaApiMock.updateForm.mock.calls[0]!;
    expect(formId).toBe('form-1');
    expect(input).toMatchObject({
      enabled: true,
      ownerStrategy: 'ROUND_ROBIN',
      recordConsent: false,
      fieldMapping: {
        full_name: { target: 'contact.fullName', origin: 'manual' },
        phone_number: { target: 'contact.phone', origin: 'manual' },
        cpf: { target: 'contact.document', origin: 'suggested' },
      },
    });
  });

  it('supervisor vê tudo em modo leitura, sem salvar nem testar', async () => {
    metaApiMock.getMappingSuggestion.mockResolvedValue({ fieldMapping: {}, sample: null });
    renderWithProviders(<LeadFormSheet form={buildForm()} assetId="asset-page-1" canManage={false} onOpenChange={vi.fn()} />);
    expect(await screen.findByText('Você está vendo em modo leitura. Só administradores alteram formulários.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Salvar/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enviar lead de teste' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Importar leads/ })).not.toBeInTheDocument();
    for (const select of screen.getAllByRole('combobox')) expect(select).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Registrar o consentimento do formulário' })).toBeDisabled();
  });
});

describe('TestLeadPanel', () => {
  it('mostra as etapas ao vivo até o lead chegar', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    metaApiMock.sendTestLead.mockResolvedValue({ intakeId: null, leadgenId: 'lg-1' });
    metaApiMock.getTestLead
      .mockResolvedValueOnce({
        steps: [
          { id: 'received', status: 'ok', label: 'Lead de teste recebido da Meta' },
          { id: 'read', status: 'pending', label: 'Lead lido com a permissão do LeadEngine' },
          { id: 'contact', status: 'pending', label: 'Contato criado ou atualizado' },
          { id: 'assigned', status: 'pending', label: 'Lead distribuído' },
        ],
        issue: null,
        contactId: null,
        leadId: null,
      })
      .mockResolvedValue({
        steps: [
          { id: 'received', status: 'ok', label: 'Lead de teste recebido da Meta' },
          { id: 'read', status: 'ok', label: 'Lead lido com a permissão do LeadEngine' },
          { id: 'contact', status: 'ok', label: 'Contato criado ou atualizado' },
          { id: 'assigned', status: 'ok', label: 'Distribuído para Bruna' },
        ],
        issue: null,
        contactId: 'c1',
        leadId: 'l1',
      });

    renderWithProviders(<TestLeadPanel formId="form-1" canManage />);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole('button', { name: 'Enviar lead de teste' }));

    const steps = await screen.findByRole('list', { name: 'Etapas do lead de teste' });
    await waitFor(() => expect(steps.querySelector('[data-step="received"]')).toHaveAttribute('data-status', 'ok'));
    expect(steps.querySelector('[data-step="read"]')).toHaveAttribute('data-status', 'pending');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByText('Tudo certo! O lead de teste chegou como um lead real.')).toBeInTheDocument();
    expect(screen.getByText('Distribuído para Bruna')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ver lead' })).toHaveAttribute('href', '/crm/leads/l1');
    vi.useRealTimers();
  });

  it('acusa o bloqueio do Acesso a leads com a ação exata e o aviso sobre o teste da Meta', async () => {
    metaApiMock.sendTestLead.mockResolvedValue({ intakeId: null, leadgenId: 'lg-2' });
    metaApiMock.getTestLead.mockResolvedValue({
      steps: [
        { id: 'received', status: 'ok', label: 'Lead de teste recebido da Meta' },
        { id: 'read', status: 'error', label: 'Lead lido com a permissão do LeadEngine' },
        { id: 'contact', status: 'pending', label: 'Contato criado ou atualizado' },
        { id: 'assigned', status: 'pending', label: 'Lead distribuído' },
      ],
      issue: {
        code: 'LEADS_ACCESS_BLOCKED',
        title: 'A Meta bloqueou o acesso do LeadEngine aos leads desta Página',
        action: 'Um administrador do portfólio precisa liberar em Configurações do negócio › Integrações › Acesso a leads › CRMs, escolhendo o LeadEngine.',
        helpUrl: 'https://business.facebook.com/settings/leads-accesses',
      },
      contactId: null,
      leadId: null,
    });
    renderWithProviders(<TestLeadPanel formId="form-1" canManage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Enviar lead de teste' }));

    expect(await screen.findByText('A Meta bloqueou o acesso do LeadEngine aos leads desta Página')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Abrir na Meta/ })).toHaveAttribute('href', 'https://business.facebook.com/settings/leads-accesses');
    expect(screen.getByText(/A ferramenta de teste da própria Meta pode mostrar sucesso/)).toBeInTheDocument();
    // Código cru só nos detalhes técnicos.
    expect(screen.getByText('LEADS_ACCESS_BLOCKED').closest('details')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Já liberei, testar de novo' }));
    expect(metaApiMock.sendTestLead).toHaveBeenCalledTimes(2);
  });
});

/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({
  readResources: vi.fn(),
  readScenario: vi.fn(),
  previewAudience: vi.fn(),
  createCampaign: vi.fn(),
}));
vi.mock('../vox-api', () => api);
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { NewCampaignWizard } from '../NewCampaignWizard.jsx';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const connection = { revision: 'rev-1', currency: 'USD' };
const resources = (available = 3) => ({
  lines: { max: 5, available },
  phoneNumbers: [{ id: 385, number: '554123910018', label: null }],
  scenarios: [{ id: 2427, title: 'Oferta Saque Fácil', publishedAt: '2026-12-11T19:00:00Z', hasDraft: false }],
});

function renderWizard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <NewCampaignWizard open onOpenChange={onOpenChange} connection={connection} tenantKey="tenant-1" />
    </QueryClientProvider>,
  );
  return { onOpenChange };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('NewCampaignWizard', () => {
  it('cria a campanha a partir de uma planilha, com telefone detectado e variáveis do roteiro', async () => {
    const user = userEvent.setup();
    api.readResources.mockResolvedValue(resources());
    api.readScenario.mockResolvedValue({ id: 2427, variables: ['first_name', 'saque', 'convenio'], steps: [] });
    api.previewAudience.mockImplementation(async ({ source }) => ({
      counts: { total: source.rows.length, eligible: 2, excluded: { DUPLICATE: 1 } },
      variables: ['phone', ...source.variables.map((item) => item.name)],
      sample: [{ phone: '•••• 0000', first_name: 'Maria' }],
    }));
    api.createCampaign.mockResolvedValue({ campaign: { id: 91, status: 'ongoing' }, audience: { total: 3, eligible: 2, excluded: { DUPLICATE: 1 } } });
    const { onOpenChange } = renderWizard();

    await user.type(await screen.findByLabelText('Nome da campanha'), 'Saque Paraipaba');
    await user.selectOptions(screen.getByLabelText('Roteiro da ligação'), '2427');
    await user.selectOptions(screen.getByLabelText('Número que vai ligar'), '385');
    await user.click(screen.getByRole('button', { name: 'Continuar' }));

    await user.click(screen.getByRole('button', { name: /Planilha/ }));
    const csv = '﻿Nome;Telefone;Saque\nMaria;(85) 99999-0000;R$ 10\nJoão;85988887777;R$ 20\nMaria;85999990000;R$ 10\n';
    await user.upload(document.getElementById('vox-wizard-file'), new File([csv], 'contatos.csv', { type: 'text/csv' }));

    expect(await screen.findByLabelText('Coluna com o telefone')).toHaveValue('Telefone');
    const nameInput = screen.getByLabelText('Nome');
    expect(nameInput).toHaveValue('nome');
    expect(screen.getByLabelText('Saque')).toHaveValue('saque');
    // {{first_name}} ainda não está coberta: renomeia a coluna Nome.
    const coverage = screen.getByText('O roteiro usa estas informações').parentElement;
    expect(within(coverage).getByText('{{first_name}}').parentElement).toHaveTextContent('faltando');
    await user.clear(nameInput);
    await user.type(nameInput, 'first_name');
    await waitFor(() => expect(within(coverage).getByText('{{first_name}}').parentElement).toHaveTextContent('coberta'));

    expect(await screen.findByText(/contatos serão chamados/)).toBeInTheDocument();
    expect(screen.getByText('Telefone repetido na lista')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continuar' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Continuar' }));

    expect(screen.getByText('A conta tem 5 linhas. Campanhas rodando juntas dividem essas linhas.')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Tentativas por contato'), '3');
    await user.click(screen.getByRole('button', { name: '2 horas' }));
    await user.click(screen.getByRole('button', { name: 'Continuar' }));

    await user.click(screen.getByLabelText(/Iniciar agora/));
    const submit = screen.getByRole('button', { name: 'Criar e iniciar ligações' });
    await user.click(submit);

    await waitFor(() => expect(api.createCampaign).toHaveBeenCalledTimes(1));
    expect(api.createCampaign.mock.calls[0][0]).toEqual({
      revision: 'rev-1',
      title: 'Saque Paraipaba',
      scenarioId: 2427,
      phoneNumberId: 385,
      maxLines: 5,
      workingTime: { start: '09:00', end: '18:00' },
      attempts: { max: 3, intervalMinutes: 120 },
      launch: { mode: 'now' },
      source: {
        type: 'rows',
        phoneColumn: 'Telefone',
        variables: [{ column: 'Nome', name: 'first_name' }, { column: 'Saque', name: 'saque' }],
        rows: [
          { Telefone: '(85) 99999-0000', Nome: 'Maria', Saque: 'R$ 10' },
          { Telefone: '85988887777', Nome: 'João', Saque: 'R$ 20' },
          { Telefone: '85999990000', Nome: 'Maria', Saque: 'R$ 10' },
        ],
      },
    });
    expect(api.previewAudience.mock.calls.at(-1)[0]).toMatchObject({ revision: 'rev-1', source: { type: 'rows', phoneColumn: 'Telefone' } });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('usa os filtros do CRM e mostra os motivos de exclusão em linguagem simples', async () => {
    const user = userEvent.setup();
    api.readResources.mockResolvedValue(resources());
    api.readScenario.mockResolvedValue({ id: 2427, variables: ['first_name'], steps: [] });
    api.previewAudience.mockResolvedValue({
      counts: { total: 40, eligible: 31, excluded: { NO_LEGAL_BASIS: 6, OPT_OUT: 3 } },
      variables: ['phone', 'first_name', 'convenio', 'saque'],
      sample: [],
    });
    renderWizard();

    await user.type(await screen.findByLabelText('Nome da campanha'), 'Leads novos');
    await user.selectOptions(screen.getByLabelText('Roteiro da ligação'), '2427');
    await user.selectOptions(screen.getByLabelText('Número que vai ligar'), '385');
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    await user.click(screen.getByRole('button', { name: /Leads do LeadEngine/ }));
    await user.click(screen.getByRole('button', { name: 'Proposta' }));
    await user.type(screen.getByLabelText('Convênios'), 'Paraipaba{Enter}');

    expect(await screen.findByText('31')).toBeInTheDocument();
    expect(screen.getByText('Sem autorização registrada para contato')).toBeInTheDocument();
    await waitFor(() => expect(api.previewAudience.mock.calls.at(-1)[0]).toEqual({
      revision: 'rev-1', source: { type: 'crm', stages: ['proposta'], convenios: ['Paraipaba'] },
    }));
  });

  it('quando a Vox recusa iniciar e guarda o rascunho, fecha e explica (não cria outro a cada tentativa)', async () => {
    const user = userEvent.setup();
    api.readResources.mockResolvedValue(resources());
    api.readScenario.mockResolvedValue({ id: 2427, variables: ['first_name'], steps: [] });
    api.previewAudience.mockResolvedValue({ counts: { total: 2, eligible: 2, excluded: {} }, variables: ['phone', 'first_name'], sample: [] });
    api.createCampaign.mockRejectedValue(Object.assign(new Error('recusa'), {
      status: 409,
      payload: { error: {
        code: 'VOX_CAMPAIGN_NOT_READY',
        message: 'O número que faz as ligações não tem transferência configurada na Vox. A campanha ficou salva como rascunho na Vox.',
        details: { step: 'launch', campaignId: 3906, voxCode: 781 },
      } },
    }));
    const { onOpenChange } = renderWizard();

    await user.type(await screen.findByLabelText('Nome da campanha'), 'Leads novos');
    await user.selectOptions(screen.getByLabelText('Roteiro da ligação'), '2427');
    await user.selectOptions(screen.getByLabelText('Número que vai ligar'), '385');
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    await user.click(screen.getByRole('button', { name: /Leads do LeadEngine/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continuar' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    await user.click(screen.getByLabelText(/Iniciar agora/));
    await user.click(screen.getByRole('button', { name: 'Criar e iniciar ligações' }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('inicie o rascunho pela lista de campanhas'), expect.anything());
    expect(api.createCampaign).toHaveBeenCalledTimes(1);
  });

  it('não bloqueia pelas linhas "livres" do discador novo, só quando a conta não tem linhas', async () => {
    api.readResources.mockResolvedValue(resources(0));
    renderWizard();
    expect(await screen.findByLabelText('Nome da campanha')).toBeInTheDocument();
    expect(screen.queryByText('A conta da Vox não tem linhas de ligação contratadas.')).not.toBeInTheDocument();
    cleanup();

    api.readResources.mockResolvedValue({ ...resources(0), lines: { max: 0, available: 0 } });
    renderWizard();
    expect(await screen.findByText('A conta da Vox não tem linhas de ligação contratadas.')).toBeInTheDocument();
  });
});

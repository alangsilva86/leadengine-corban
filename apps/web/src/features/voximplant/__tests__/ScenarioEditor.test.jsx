/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({
  readScenario: vi.fn(),
  saveScenarioDraft: vi.fn(),
  publishScenario: vi.fn(),
}));
vi.mock('../vox-api', () => api);
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ScenarioEditor } from '../ScenarioEditor.jsx';

const view = {
  id: 3051, title: 'Oferta Saque Fácil', draftVersionId: 25208, hasUnpublishedChanges: false, inUse: true,
  publishedAt: '2026-12-11T19:12:10Z', variables: ['first_name', 'saque'],
  steps: [
    { id: 'call', kind: 'call', label: '', fields: { dialSeconds: 60, voicemailDetection: true }, next: [{ label: 'Atendeu', to: 'ask' }] },
    {
      id: 'ask', kind: 'question', label: 'Saudação / Oferta',
      fields: { text: '{{first_name}}, tudo bem?', retryText: 'Não entendi.', answers: [{ id: 'PORT 1', label: 'Sim', phrases: ['sim', 'quero'] }] },
      next: [{ label: 'Sim', to: 'wa' }, { label: 'Não', to: 'bye' }],
    },
    {
      id: 'wa', kind: 'whatsapp', label: 'Whatsapp WEB falha', fields: { text: 'Tentei falar com você', destination: 'WhatsApp 041-washington', valid: false },
      next: [], warning: 'A mensagem está com defeito e não é enviada.',
    },
    { id: 'bye', kind: 'speech', label: 'Despedida', fields: { text: 'Tenha um ótimo dia!' }, next: [] },
  ],
};

function renderEditor(canManage = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ScenarioEditor scenarioId={3051} connection={{ revision: 'rev-1' }} tenantKey="tenant-1" canManage={canManage} onBack={vi.fn()} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ScenarioEditor', () => {
  it('mostra os passos, o aviso do WhatsApp quebrado e a prévia com dados de exemplo', async () => {
    api.readScenario.mockResolvedValue(view);
    renderEditor();
    expect(await screen.findByText('A mensagem está com defeito e não é enviada.')).toBeInTheDocument();
    expect(screen.getByText('Em uso por campanha')).toBeInTheDocument();
    expect(screen.getByText('Maria, tudo bem?')).toBeInTheDocument();
    expect(screen.getAllByText('Despedida').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Salvar rascunho' })).toBeDisabled();
  });

  it('salva só os campos alterados e volta a ficar limpo', async () => {
    const user = userEvent.setup();
    api.readScenario.mockResolvedValue(view);
    api.saveScenarioDraft.mockResolvedValue({ ...view, draftVersionId: 25210, hasUnpublishedChanges: true });
    renderEditor();

    const bye = (await screen.findAllByLabelText('O que a ligação fala'))[1];
    await user.clear(bye);
    await user.type(bye, 'Até logo, {{{{first_name}}!'); // em user-event, {{ digita uma chave literal
    await user.type(screen.getByLabelText('Respostas entendidas como Sim'), 'claro{Enter}');
    const dial = screen.getByLabelText('Deixar tocando por');
    await user.clear(dial);
    await user.type(dial, '45');
    // Volta o tempo ao original: não deve ir no pedido.
    await user.clear(dial);
    await user.type(dial, '60');

    await user.click(screen.getByRole('button', { name: 'Salvar rascunho' }));
    await waitFor(() => expect(api.saveScenarioDraft).toHaveBeenCalledTimes(1));
    expect(api.saveScenarioDraft.mock.calls[0][0]).toEqual({
      id: 3051,
      revision: 'rev-1',
      draftVersionId: 25208,
      changes: [
        { stepId: 'bye', field: 'text', value: 'Até logo, {{first_name}}!' },
        { stepId: 'ask', field: 'answers.PORT 1.phrases', value: ['sim', 'quero', 'claro'] },
      ],
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Salvar rascunho' })).toBeDisabled());
  });

  it('pede para recarregar quando a Vox recusa por conflito', async () => {
    const user = userEvent.setup();
    api.readScenario.mockResolvedValue(view);
    api.saveScenarioDraft.mockRejectedValue(Object.assign(new Error('conflito'), { status: 409 }));
    renderEditor();
    const [ask] = await screen.findAllByLabelText('O que a ligação fala');
    await user.type(ask, '!');
    await user.click(screen.getByRole('button', { name: 'Salvar rascunho' }));
    expect(await screen.findByRole('button', { name: 'Recarregar roteiro' })).toBeInTheDocument();
  });

  it('é só leitura para quem não é administrador', async () => {
    api.readScenario.mockResolvedValue(view);
    renderEditor(false);
    const [ask] = await screen.findAllByLabelText('O que a ligação fala');
    expect(ask).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Publicar' })).not.toBeInTheDocument();
  });
});

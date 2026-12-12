/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({
  readScenario: vi.fn(),
  readVoices: vi.fn(async () => catalog),
  saveScenarioDraft: vi.fn(),
  publishScenario: vi.fn(),
  applyScenarioSuggestions: vi.fn(),
  revertScenarioDraft: vi.fn(),
}));
vi.mock('../vox-api', () => api);
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ScenarioEditor } from '../ScenarioEditor.jsx';

const catalog = {
  voices: [
    { provider: 'ElevenLabs', value: 'pt_BR_Rener_x', name: 'Rener', gender: 'male', recommended: true, pricePerMillion: 60 },
    { provider: 'ElevenLabs', value: 'pt_BR_Conrado_y', name: 'Conrado', gender: 'male', recommended: true, pricePerMillion: 60 },
    { provider: 'Microsoft', value: 'Neural.pt_BR_AntonioNeural', name: 'Antonio', gender: 'male', recommended: true, pricePerMillion: 20 },
    { provider: 'Google', value: 'pt_BR_Wavenet_A', name: 'Wavenet A', gender: 'female', recommended: false, pricePerMillion: 30 },
  ],
  models: [
    { id: 'eleven_flash_v2_5', label: 'Flash v2.5', recommended: true, deprecated: false, pricePerMillion: 60, description: 'Rápido e natural.' },
    { id: 'eleven_multilingual_v2', label: 'Multilingual v2', recommended: false, deprecated: false, pricePerMillion: 120, description: 'Mais caro.' },
    { id: 'eleven_turbo_v2_5', label: 'Turbo v2.5', recommended: false, deprecated: true, pricePerMillion: 60, description: 'Descontinuado.' },
  ],
  defaults: { model: 'eleven_flash_v2_5', stability: 60, similarity: 75, style: 10 },
};
const voice = {
  provider: 'ElevenLabs', voice: 'pt_BR_Conrado_y', model: 'eleven_turbo_v2_5', stability: 50, similarity: 50, style: 48, mixed: false, blocks: 2,
};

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
    api.saveScenarioDraft.mockRejectedValue(Object.assign(new Error('conflito'), { status: 409, payload: { error: { code: 'VOX_SCENARIO_CHANGED' } } }));
    renderEditor();
    const [ask] = await screen.findAllByLabelText('O que a ligação fala');
    await user.type(ask, '!');
    await user.click(screen.getByRole('button', { name: 'Salvar rascunho' }));
    expect(await screen.findByRole('button', { name: 'Recarregar roteiro' })).toBeInTheDocument();
  });

  it('versão publicada mudou na Vox: oferece atualizar o rascunho ou publicar por cima', async () => {
    const user = userEvent.setup();
    const changed = Object.assign(new Error('mudou'), { status: 409, payload: { error: { code: 'VOX_SCENARIO_PUBLIC_CHANGED' } } });
    api.readScenario.mockResolvedValue({ ...view, hasUnpublishedChanges: true });
    api.publishScenario.mockRejectedValueOnce(changed).mockResolvedValueOnce({ ...view, draftVersionId: 25300 });
    api.revertScenarioDraft.mockResolvedValue({ ...view, draftVersionId: 25209 });
    renderEditor();

    await user.click(await screen.findByRole('button', { name: 'Publicar' }));
    await user.click(await screen.findByRole('button', { name: 'Publicar mesmo assim' }));
    expect(await screen.findByText(/versão publicada na Vox mudou/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Atualizar para a versão publicada' }));
    await waitFor(() => expect(api.revertScenarioDraft).toHaveBeenCalledTimes(1));
    expect(api.revertScenarioDraft.mock.calls[0][0]).toEqual({ id: 3051, revision: 'rev-1', draftVersionId: 25208 });
    await waitFor(() => expect(screen.queryByText(/versão publicada na Vox mudou/)).not.toBeInTheDocument());

    // A outra saída: publicar por cima manda force.
    api.publishScenario.mockReset();
    api.publishScenario.mockRejectedValueOnce(changed).mockResolvedValueOnce({ ...view, draftVersionId: 25300 });
    api.readScenario.mockResolvedValue({ ...view, hasUnpublishedChanges: true });
    cleanup();
    renderEditor();
    await user.click(await screen.findByRole('button', { name: 'Publicar' }));
    await user.click(await screen.findByRole('button', { name: 'Publicar mesmo assim' }));
    await user.click(await screen.findByRole('button', { name: 'Publicar este rascunho por cima' }));
    await waitFor(() => expect(api.publishScenario).toHaveBeenCalledTimes(2));
    expect(api.publishScenario.mock.calls[1][0]).toEqual({ id: 3051, revision: 'rev-1', draftVersionId: 25208, force: true });
  });

  it('quando a Vox recusa publicar, mostra o motivo dela em vez de pedir para recarregar', async () => {
    const user = userEvent.setup();
    api.readScenario.mockResolvedValue({ ...view, hasUnpublishedChanges: true });
    api.publishScenario.mockRejectedValue(Object.assign(new Error('A Vox não aceitou a operação: Scenario has errors (código 601).'), {
      status: 409, payload: { error: { code: 'VOX_REJECTED', message: 'A Vox não aceitou a operação: Scenario has errors (código 601).' } },
    }));
    renderEditor();
    await user.click(await screen.findByRole('button', { name: 'Publicar' }));
    await user.click(await screen.findByRole('button', { name: 'Publicar mesmo assim' }));
    expect(await screen.findByText(/A Vox não aceitou a operação: Scenario has errors/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Recarregar roteiro' })).not.toBeInTheDocument();
  });

  it('é só leitura para quem não é administrador', async () => {
    api.readScenario.mockResolvedValue(view);
    renderEditor(false);
    const [ask] = await screen.findAllByLabelText('O que a ligação fala');
    expect(ask).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Publicar' })).not.toBeInTheDocument();
  });

  it('troca a voz e o modelo e manda junto no salvar', async () => {
    const user = userEvent.setup();
    api.readScenario.mockResolvedValue({ ...view, voice });
    api.saveScenarioDraft.mockResolvedValue({ ...view, draftVersionId: 25210, voice: { ...voice, model: 'eleven_flash_v2_5' } });
    renderEditor();

    const picker = await screen.findByLabelText('Voz');
    await waitFor(() => expect(picker).toHaveValue('ElevenLabs|pt_BR_Conrado_y'));
    expect(screen.getByText(/descontinuado pela ElevenLabs/)).toBeInTheDocument();
    expect(screen.getByLabelText('Modelo')).toHaveValue('eleven_turbo_v2_5');
    expect(screen.getByText(/a cada mil ligações atendidas/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Salvar rascunho' })).toBeDisabled();

    await user.selectOptions(screen.getByLabelText('Modelo'), 'eleven_flash_v2_5');
    await user.click(screen.getByRole('button', { name: /Usar ajustes recomendados/ }));
    await user.click(screen.getByRole('button', { name: 'Salvar rascunho' }));
    await waitFor(() => expect(api.saveScenarioDraft).toHaveBeenCalledTimes(1));
    expect(api.saveScenarioDraft.mock.calls[0][0]).toEqual({
      id: 3051, revision: 'rev-1', draftVersionId: 25208, changes: [],
      voice: { provider: 'ElevenLabs', voice: 'pt_BR_Conrado_y', model: 'eleven_flash_v2_5', stability: 60, similarity: 75, style: 10 },
    });
  });

  it('trocar para a Microsoft esconde modelo e ajustes; voltar à voz original não conta como alteração', async () => {
    const user = userEvent.setup();
    api.readScenario.mockResolvedValue({ ...view, voice });
    renderEditor();
    const picker = await screen.findByLabelText('Voz');
    await waitFor(() => expect(picker).toHaveValue('ElevenLabs|pt_BR_Conrado_y'));

    await user.selectOptions(picker, 'Microsoft|Neural.pt_BR_AntonioNeural');
    expect(screen.queryByLabelText('Modelo')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Estabilidade')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Salvar rascunho' })).toBeEnabled();

    await user.selectOptions(picker, 'ElevenLabs|pt_BR_Conrado_y');
    expect(screen.getByLabelText('Modelo')).toHaveValue('eleven_turbo_v2_5');
    expect(screen.getByRole('button', { name: 'Salvar rascunho' })).toBeDisabled();
  });

  it('aplica a sugestão do diagnóstico mesmo quando o texto não muda e deixa desfazer', async () => {
    const user = userEvent.setup();
    const issues = [
      {
        code: 'WHATSAPP_BODY_BROKEN', severity: 'error', stepId: 'wa', title: 'A mensagem “Whatsapp WEB falha” não é enviada',
        detail: 'O corpo do pedido não é um JSON válido.',
        fix: { label: 'Reescrever o corpo com o texto recuperado', changes: [{ stepId: 'wa', field: 'text', value: 'Tentei falar com você' }] },
      },
      {
        code: 'WHATSAPP_FIRST_MESSAGE_RULES', severity: 'error', stepId: 'wa', title: 'O texto não passa nas regras do primeiro contato',
        detail: 'Falta a instrução de SAIR.',
        fix: { label: 'Acrescentar a instrução de SAIR', changes: [{ stepId: 'wa', field: 'text', value: 'Tentei falar com você SAIR' }] },
      },
      { code: 'NO_ANSWER_MARKED_SUCCESS', severity: 'warning', stepId: 'call', title: 'Quem não atende é marcado como sucesso', detail: 'Mude no editor da Vox.' },
    ];
    api.readScenario.mockResolvedValue({ ...view, issues });
    api.saveScenarioDraft.mockResolvedValue({ ...view, draftVersionId: 25210, hasUnpublishedChanges: true, issues: [] });
    renderEditor();

    const diagnosis = await screen.findByRole('region', { name: 'Diagnóstico do roteiro' });
    expect(diagnosis).toHaveTextContent('2 para corrigir · 1 de atenção');
    await user.click(screen.getByRole('button', { name: 'Reescrever o corpo com o texto recuperado' }));
    expect(screen.getByText('Sugestão aplicada. Salve o rascunho para valer.')).toBeInTheDocument();
    // A outra sugestão mexe no mesmo campo: só depois de salvar.
    expect(screen.queryByRole('button', { name: 'Acrescentar a instrução de SAIR' })).not.toBeInTheDocument();
    expect(screen.getByText(/Salve o rascunho antes de aplicar/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Desfazer' }));
    expect(screen.getByRole('button', { name: 'Salvar rascunho' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Reescrever o corpo com o texto recuperado' }));

    await user.click(screen.getByRole('button', { name: 'Salvar rascunho' }));
    await waitFor(() => expect(api.saveScenarioDraft).toHaveBeenCalledTimes(1));
    expect(api.saveScenarioDraft.mock.calls[0][0].changes).toEqual([{ stepId: 'wa', field: 'text', value: 'Tentei falar com você' }]);
    expect(await screen.findByText('Diagnóstico: nenhum ponto de atenção neste roteiro.')).toBeInTheDocument();
  });

  it('aplica todas as sugestões de uma vez no rascunho e deixa pronto para publicar', async () => {
    const user = userEvent.setup();
    const issue = (code, stepId, label) => ({ code, severity: 'warning', stepId, title: `Ponto ${code}`, detail: 'Detalhe.', fix: { label, changes: [] } });
    api.readScenario.mockResolvedValue({ ...view, issues: [issue('CALL_RING_TOO_LONG', 'call', 'Tocar por 30 segundos'), issue('WHATSAPP_BODY_BROKEN', 'wa', 'Reescrever o corpo')] });
    api.applyScenarioSuggestions.mockResolvedValue({
      ...view, draftVersionId: 25210, hasUnpublishedChanges: true, issues: [], appliedSuggestions: ['Tocar por 30 segundos', 'Reescrever o corpo'],
    });
    renderEditor();

    await user.click(await screen.findByRole('button', { name: 'Aplicar todas as sugestões' }));
    await waitFor(() => expect(api.applyScenarioSuggestions).toHaveBeenCalledTimes(1));
    expect(api.applyScenarioSuggestions.mock.calls[0][0]).toEqual({ id: 3051, revision: 'rev-1', draftVersionId: 25208 });
    expect(await screen.findByText('Diagnóstico: nenhum ponto de atenção neste roteiro.')).toBeInTheDocument();
    expect(screen.getByText('Alterações não publicadas')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publicar' })).toBeEnabled();
    expect(api.saveScenarioDraft).not.toHaveBeenCalled();
  });

  it('desliga uma mensagem do webhook do painel e muda a ordem de envio de outra', async () => {
    const user = userEvent.setup();
    const managed = (id, label) => ({
      id, kind: 'whatsapp', label, next: [],
      fields: { text: 'Aqui é da Acessus. Responda SAIR para não receber.', destination: 'WhatsApp 041-washington', valid: true, managed: true, priority: 'normal', enabled: true, hasEventId: true },
    });
    api.readScenario.mockResolvedValue({ ...view, steps: [...view.steps, managed('yes', 'Whatsapp WEB'), managed('no', 'Whatsapp WEB NÃO')] });
    api.saveScenarioDraft.mockResolvedValue({ ...view, draftVersionId: 25210 });
    renderEditor();

    // O passo que aponta para outro serviço não ganha os controles.
    const priorities = await screen.findAllByLabelText('Ordem de envio');
    expect(priorities).toHaveLength(2);
    await user.selectOptions(priorities[0], 'high');
    await user.click(screen.getAllByLabelText('Enviar esta mensagem')[1]);
    expect(priorities[1]).toBeDisabled();
    expect(screen.getByText(/passa por este passo sem enviar nada/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Salvar rascunho' }));
    await waitFor(() => expect(api.saveScenarioDraft).toHaveBeenCalledTimes(1));
    expect(api.saveScenarioDraft.mock.calls[0][0].changes).toEqual([
      { stepId: 'yes', field: 'priority', value: 'high' },
      { stepId: 'no', field: 'enabled', value: false },
    ]);
  });

  it('avisa quando as falas usam vozes diferentes', async () => {
    api.readScenario.mockResolvedValue({ ...view, voice: { ...voice, mixed: true } });
    renderEditor();
    expect(await screen.findByText(/usam vozes diferentes/)).toBeInTheDocument();
  });
});

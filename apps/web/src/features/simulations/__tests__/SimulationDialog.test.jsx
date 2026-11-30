/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiMock, toastMock } = vi.hoisted(() => ({
  apiMock: { apiGet: vi.fn(), apiPost: vi.fn(), apiPatch: vi.fn(), apiDelete: vi.fn() },
  toastMock: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/api.js', () => apiMock);
vi.mock('sonner', () => ({ toast: toastMock }));

import ContactMargins from '@/features/margens/components/ContactMargins.jsx';
import { buildMargin, buildVinculo, buildVinculos } from '@/features/margens/stories/fixtures.js';
import { renderSimulationAction } from '../components/SimulateMarginAction.jsx';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

// Diálogo com formulário: folga para máquinas ocupadas.
vi.setConfig({ testTimeout: 20_000 });

const NBSP = String.fromCharCode(160);
// No DOM o testing-library normaliza o espaço não separável; em texto cru (o resumo da mensagem) ele continua lá.
const brl = (text) => text.replace('R$ ', `R$${NBSP}`);
const DAY = 86_400_000;
const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();
const apiError = (status, error = {}) => Object.assign(new Error(error.message ?? 'erro'), { status, payload: { success: false, error } });

/** Vínculo com margem livre de R$ 1.235,05 no empréstimo e R$ 462,60 no cartão, lidas há 3 dias. */
const vinculos = ({ age = 3, vinculo = {}, data = {} } = {}) =>
  buildVinculos(
    [
      buildVinculo({
        observedAt: daysAgo(age),
        margins: [
          buildMargin({ observedAt: daysAgo(age) }),
          buildMargin({ product: 'CREDIT_CARD', totalCents: 46_260, reservedCents: 0, availableCents: 46_260, observedAt: daysAgo(age) }),
        ],
        ...vinculo,
      }),
    ],
    data,
  );

const RATE_TABLE = { id: 'rt1', name: 'Tabela Normal', bank: 'Banco Exemplo', monthlyRateBps: 180, minTermMonths: 12, maxTermMonths: 96, isActive: true };

const savedSimulation = (overrides = {}) => ({
  id: 'sim-1',
  contactId: 'contact-1',
  vinculoId: 'vinc-1',
  leadId: null,
  product: 'PAYROLL_LOAN',
  installmentCents: 35_000,
  termMonths: 84,
  monthlyRateBps: 180,
  releasedCents: 1_509_952,
  totalPaidCents: 2_940_000,
  totalInterestCents: 1_430_048,
  margin: { availableCents: 123_505, observedAt: daysAgo(3), stale: false, staleAfterDays: 30 },
  rateTable: { id: 'rt1', name: 'Tabela Normal' },
  bank: 'Banco Exemplo',
  createdBy: { id: 'u1', name: 'Ana Atendente' },
  createdAt: new Date().toISOString(),
  ...overrides,
});

let server;

const mockApi = () => {
  apiMock.apiGet.mockImplementation(async (path) => {
    if (path.endsWith('/vinculos')) return { success: true, data: server.vinculos };
    if (path.startsWith('/api/credit-simulations/rate-tables')) return { success: true, data: { items: server.rateTables } };
    if (path.endsWith('/fatorcard-options')) return { success: true, data: server.fatorcard };
    if (path.includes('/simulations')) return { success: true, data: { items: server.history } };
    throw new Error(`GET inesperado: ${path}`);
  });
};

const renderCard = (options = {}) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ContactMargins contactId="contact-1" renderMarginAction={renderSimulationAction({ contactId: 'contact-1', ...options })} />
    </QueryClientProvider>,
  );
};

const openDialog = async (user) => {
  await user.click(await screen.findByRole('button', { name: 'Simular Empréstimo consignado' }));
  return screen.findByRole('dialog', { name: 'Simular empréstimo consignado' });
};

const type = async (user, input, value) => {
  await user.clear(input);
  if (value) await user.type(input, value);
};

describe('simulação no cartão de margem', () => {
  beforeEach(() => {
    server = { vinculos: vinculos(), rateTables: [RATE_TABLE], history: [] };
    mockApi();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('o empréstimo ganha "Simular"; o cartão diz que não tem simulação, em vez de esconder', async () => {
    const user = userEvent.setup({ delay: null });
    renderCard();

    expect(await screen.findByRole('button', { name: 'Simular Empréstimo consignado' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Simular Cartão consignado' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Por que não dá para simular Cartão consignado?' }));
    expect(await screen.findByText('Cartão consignado ainda não tem simulação')).toBeInTheDocument();
    expect(screen.getByText(/limite do cartão e o valor do saque dependem da regra de cada banco/)).toBeInTheDocument();
    expect(apiMock.apiPost).not.toHaveBeenCalled();
  });

  it('simula o saque com margem bloqueada, avisa e salva a versão e o estado apresentados', async () => {
    const user = userEvent.setup({ delay: null });
    const observedAt = daysAgo(3);
    const margin = { availability: 'BLOCKED', availableCents: 20_000, observedAt, stale: false };
    const option = {
      id: 'go-72-normal', table: 'Normal', monthlyRateBps: 550, termMonths: 72,
      coefficient: 0.06, firstDueDate: '2027-01-15', minimumReleasedCents: 50_000,
    };
    server.vinculos = vinculos({
      vinculo: {
        source: 'margens',
        convenio: { id: 'goiania-prefeitura', name: 'Prefeitura de Goiânia' },
        margins: [buildMargin({ product: 'BENEFIT_WITHDRAWAL', ...margin })],
      },
    });
    server.fatorcard = { catalogVersion: 40, simulationDate: '2026-11-30', margin, options: [option] };
    apiMock.apiPost.mockResolvedValue({
      success: true,
      data: savedSimulation({ product: 'BENEFIT_WITHDRAWAL', margin, releasedCents: 333_333, fatorcard: option }),
    });
    renderCard();

    await user.click(await screen.findByRole('button', { name: 'Simular Cartão benefício (saque)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Simular Cartão Benefício — Saque' });
    expect(within(dialog).getByText('Margem bloqueada no portal.')).toBeInTheDocument();
    expect(await within(dialog).findByText('R$ 3.333,33')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Salvar simulação' }));
    expect(await within(dialog).findByText('Simulação salva.')).toBeInTheDocument();
    expect(apiMock.apiPost).toHaveBeenCalledWith('/api/contacts/contact-1/vinculos/vinc-1/simulations', {
      product: 'BENEFIT_WITHDRAWAL',
      installmentCents: 20_000,
      termMonths: 72,
      fatorcard: {
        optionId: option.id, catalogVersion: 40, simulationDate: '2026-11-30', marginAvailability: 'BLOCKED',
      },
    });
  });

  it('sem margem disponível, vínculo suprimido ou óbito: não oferece simulação', async () => {
    server.vinculos = vinculos({ vinculo: { margins: [buildMargin({ availableCents: 0, availability: 'ZERO' })] } });
    renderCard();
    expect(await screen.findByText('Zerada')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Simular/ })).not.toBeInTheDocument();

    cleanup();
    server.vinculos = vinculos({ vinculo: { suppression: { suppressed: true, reason: 'DO_NOT_CONTACT', at: daysAgo(1) } } });
    renderCard();
    expect(await screen.findByText('Não contatar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Simular/ })).not.toBeInTheDocument();

    cleanup();
    server.vinculos = vinculos({ data: { contact: { isBlocked: true, deceasedAt: daysAgo(1), suppressions: [] }, suppressed: true } });
    renderCard();
    expect(await screen.findByText(/Óbito informado/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Simular/ })).not.toBeInTheDocument();

    // Vínculo sem margem nenhuma (releitura veio vazia): o cartão diz isso e não há o que simular.
    cleanup();
    server.vinculos = vinculos({ vinculo: { margins: [] } });
    renderCard();
    expect(await screen.findByText('Nenhuma margem lida para este vínculo.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Simular|Sem simulação/ })).not.toBeInTheDocument();
  });

  it('abre com a parcela pré-preenchida com a margem livre, a primeira tabela e o resultado ao vivo', async () => {
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);

    expect(within(dialog).getByText(/Governo do Estado de Goiás · matrícula 0012345-6/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Parcela (R$)')).toHaveValue('1.235,05');
    expect(within(dialog).getByLabelText('Prazo (meses)')).toHaveValue('84');
    await waitFor(() => expect(within(dialog).getByLabelText('Tabela de taxa')).toHaveValue('rt1'));
    expect(within(dialog).getByRole('option', { name: 'Tabela Normal · Banco Exemplo · 1,80% a.m. · 12–96 meses' })).toBeInTheDocument();
    expect(within(dialog).getByRole('option', { name: 'Digitar a taxa' })).toBeInTheDocument();
    // 1.235,05 × 84 a 1,80%: 123505 × 43,14148690… = 5.328.189,34 centavos.
    expect(within(dialog).getByTestId('simulation-released')).toHaveTextContent('R$ 53.281,89');
    expect(within(dialog).getByTestId('simulation-total')).toHaveTextContent('R$ 103.744,20');
    expect(within(dialog).getByTestId('simulation-interest')).toHaveTextContent('R$ 50.462,31');

    // Muda a parcela: o resultado acompanha, sem chamar a API.
    await type(user, within(dialog).getByLabelText('Parcela (R$)'), '350,00');
    expect(within(dialog).getByTestId('simulation-released')).toHaveTextContent('R$ 15.099,52');
    expect(within(dialog).getByTestId('simulation-total')).toHaveTextContent('R$ 29.400,00');
    expect(within(dialog).getByTestId('simulation-interest')).toHaveTextContent('R$ 14.300,48');
    expect(apiMock.apiPost).not.toHaveBeenCalled();
  });

  it('mostra o que o cálculo não inclui', async () => {
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);
    expect(
      within(dialog).getByText(
        'Estimativa pela Tabela Price, só com a taxa de juros. Não inclui IOF, seguro prestamista, tarifas nem o CET. O valor final é sempre o da proposta do banco.',
      ),
    ).toBeInTheDocument();
  });

  it('bloqueia a parcela acima da margem: avisa, desabilita salvar e não chama a API', async () => {
    const user = userEvent.setup({ delay: null });
    renderCard({ onUseInMessage: vi.fn() });
    const dialog = await openDialog(user);
    const installment = within(dialog).getByLabelText('Parcela (R$)');

    await type(user, installment, '1.235,06');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A parcela passa da margem livre (R$ 1.235,05). O desconto em folha não pode ser maior que a margem.');
    expect(installment).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByRole('button', { name: 'Salvar simulação' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Salvar e levar à mensagem' })).toBeDisabled();
    await user.type(installment, '{Enter}');
    expect(apiMock.apiPost).not.toHaveBeenCalled();

    // Voltando para dentro da margem, libera.
    await type(user, installment, '1.235,05');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Salvar simulação' })).toBeEnabled();
  });

  it('se a margem mudou no servidor, mostra a recusa com a margem atual', async () => {
    apiMock.apiPost.mockRejectedValue(apiError(422, { code: 'INSTALLMENT_ABOVE_MARGIN', message: 'A parcela passa da margem.', details: { marginAvailableCents: 90_000 } }));
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);

    await user.click(within(dialog).getByRole('button', { name: 'Salvar simulação' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A parcela passa da margem livre deste produto, que agora é R$ 900,00. Ajuste a parcela.');
    // A leitura que a tela tinha está velha: busca os vínculos de novo.
    await waitFor(() => expect(apiMock.apiGet.mock.calls.filter(([path]) => path.endsWith('/vinculos')).length).toBeGreaterThan(1));
  });

  it('margem lida há mais de 30 dias: avisa e oferece "Pedir nova leitura"; a simulação continua liberada', async () => {
    server.vinculos = vinculos({ age: 45 });
    apiMock.apiPost.mockResolvedValue({ success: true, data: { requestedAt: new Date().toISOString() } });
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);

    const notice = within(dialog).getByRole('note');
    expect(notice).toHaveTextContent('Margem desatualizada. Lida há 45 dias: ela pode ter mudado no portal.');
    expect(notice).toHaveTextContent('a simulação fica marcada como feita sobre margem desatualizada');
    expect(within(dialog).getByRole('button', { name: 'Salvar simulação' })).toBeEnabled();

    await user.click(within(notice).getByRole('button', { name: 'Pedir nova leitura' }));
    expect(apiMock.apiPost).toHaveBeenCalledWith('/api/contacts/contact-1/vinculos/vinc-1/refresh-request', {});
    expect(await within(notice).findByRole('status')).toHaveTextContent(/Nova leitura pedida em \d{2}\/\d{2} às \d{2}:\d{2}/);
    expect(within(notice).queryByRole('button', { name: 'Pedir nova leitura' })).not.toBeInTheDocument();
  });

  it('margem recente não mostra o aviso de desatualizada', async () => {
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);
    expect(within(dialog).queryByRole('note')).not.toBeInTheDocument();
    expect(within(dialog).getByText(/Lida há 3 dias/)).toBeInTheDocument();
  });

  it('salva com a tabela escolhida: envia inteiros (centavos, meses, pontos-base) e mostra no histórico', async () => {
    apiMock.apiPost.mockImplementation(async () => {
      // O servidor passa a devolver a simulação no histórico (a tela busca de novo depois de salvar).
      server.history = [savedSimulation()];
      return { success: true, data: savedSimulation() };
    });
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByLabelText('Tabela de taxa')).toHaveValue('rt1'));

    await type(user, within(dialog).getByLabelText('Parcela (R$)'), '350');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar simulação' }));

    expect(apiMock.apiPost).toHaveBeenCalledWith('/api/contacts/contact-1/vinculos/vinc-1/simulations', {
      product: 'PAYROLL_LOAN',
      installmentCents: 35_000,
      termMonths: 84,
      monthlyRateBps: 180,
      rateTableId: 'rt1',
    });
    expect(await within(dialog).findByRole('status')).toHaveTextContent('Simulação salva.');
    const history = within(dialog).getByRole('region', { name: 'Simulações anteriores deste vínculo' });
    expect(within(history).getByText('R$ 15.099,52')).toBeInTheDocument();
    expect(within(history).getByText(/· R\$ 350,00 × 84 meses · 1,80% a\.m\./)).toBeInTheDocument();
    expect(within(history).getByText(/Ana Atendente · Banco Exemplo/)).toBeInTheDocument();
  });

  it('digitando a taxa: envia a taxa em pontos-base e o banco informado; tabela fora do prazo bloqueia', async () => {
    apiMock.apiPost.mockResolvedValue({ success: true, data: savedSimulation({ rateTable: null, bank: 'Banco Digitado', monthlyRateBps: 166 }) });
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByLabelText('Tabela de taxa')).toHaveValue('rt1'));

    // Com a tabela (12–96 meses), 120 meses bloqueia.
    await type(user, within(dialog).getByLabelText('Prazo (meses)'), '120');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A tabela Tabela Normal aceita de 12 a 96 meses.');
    expect(within(dialog).getByRole('button', { name: 'Salvar simulação' })).toBeDisabled();

    await user.selectOptions(within(dialog).getByLabelText('Tabela de taxa'), 'manual');
    expect(within(dialog).getByRole('button', { name: 'Salvar simulação' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Taxa (% ao mês)'), '1,66');
    await user.type(within(dialog).getByLabelText('Banco (opcional)'), 'Banco Digitado');
    await type(user, within(dialog).getByLabelText('Prazo (meses)'), '120');
    await type(user, within(dialog).getByLabelText('Parcela (R$)'), '500,00');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar simulação' }));

    expect(apiMock.apiPost).toHaveBeenCalledWith('/api/contacts/contact-1/vinculos/vinc-1/simulations', {
      product: 'PAYROLL_LOAN',
      installmentCents: 50_000,
      termMonths: 120,
      monthlyRateBps: 166,
      bank: 'Banco Digitado',
    });
  });

  it('sem tabela cadastrada: o atendente digita a taxa', async () => {
    server.rateTables = [];
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);

    expect(await within(dialog).findByText(/Nenhuma tabela cadastrada/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Tabela de taxa')).toHaveValue('manual');
    expect(within(dialog).getByText('Preencha a parcela, o prazo e a taxa para ver o valor liberado.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Taxa (% ao mês)'), '2');
    expect(within(dialog).getByTestId('simulation-released')).toBeInTheDocument();
  });

  it('valor desejado: calcula a parcela necessária (para cima) e preenche o campo', async () => {
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByLabelText('Tabela de taxa')).toHaveValue('rt1'));

    await user.type(within(dialog).getByLabelText('Ou parta do valor que o cliente quer (R$)'), '10.000,00');
    await user.click(within(dialog).getByRole('button', { name: 'Calcular parcela' }));

    expect(within(dialog).getByLabelText('Parcela (R$)')).toHaveValue('231,80');
    // A parcela arredondada para cima libera um pouco mais que o pedido.
    expect(within(dialog).getByTestId('simulation-released')).toHaveTextContent('R$ 10.000,19');
  });

  it('levar ao chat: salva, entrega o resumo para o campo de mensagem e fecha — sem enviar nada', async () => {
    apiMock.apiPost.mockResolvedValue({ success: true, data: savedSimulation() });
    const onUseInMessage = vi.fn(() => true);
    const user = userEvent.setup({ delay: null });
    renderCard({ onUseInMessage });
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByLabelText('Tabela de taxa')).toHaveValue('rt1'));
    await type(user, within(dialog).getByLabelText('Parcela (R$)'), '350,00');

    await user.click(within(dialog).getByRole('button', { name: 'Salvar e levar à mensagem' }));

    await waitFor(() => expect(onUseInMessage).toHaveBeenCalledTimes(1));
    const [text] = onUseInMessage.mock.calls[0];
    expect(text).toContain('Simulação de empréstimo consignado:');
    expect(text).toContain(brl('• Valor liberado estimado: R$ 15.099,52'));
    expect(text).toContain(brl('• 84 parcelas de R$ 350,00'));
    expect(text).toContain('não inclui IOF, seguro nem tarifas');
    // A única escrita é a simulação: nenhuma rota de mensagem é chamada daqui.
    expect(apiMock.apiPost).toHaveBeenCalledTimes(1);
    expect(apiMock.apiPost.mock.calls[0][0]).toBe('/api/contacts/contact-1/vinculos/vinc-1/simulations');
    expect(apiMock.apiPost.mock.calls.some(([path]) => /messages|send/i.test(path))).toBe(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(toastMock.success).toHaveBeenCalledWith('Resumo no campo de mensagem', { description: 'Revise o texto antes de enviar.' });
  });

  it('histórico: leva uma simulação antiga ao campo de mensagem e marca as feitas sobre margem desatualizada', async () => {
    server.history = [
      savedSimulation({ id: 'sim-9', installmentCents: 50_000, termMonths: 96, monthlyRateBps: 166, releasedCents: 2_391_962, totalPaidCents: 4_800_000, margin: { stale: true } }),
    ];
    const onUseInMessage = vi.fn(() => true);
    const user = userEvent.setup({ delay: null });
    renderCard({ onUseInMessage });
    const dialog = await openDialog(user);

    const history = within(dialog).getByRole('region', { name: 'Simulações anteriores deste vínculo' });
    expect(await within(history).findByText('Margem desatualizada')).toBeInTheDocument();
    expect(apiMock.apiGet).toHaveBeenCalledWith('/api/contacts/contact-1/simulations?vinculoId=vinc-1');
    await user.click(within(history).getByRole('button', { name: /Levar à mensagem: simulação de R\$\s23\.919,62/ }));

    expect(onUseInMessage).toHaveBeenCalledWith(expect.stringContaining(brl('• 96 parcelas de R$ 500,00')));
    expect(apiMock.apiPost).not.toHaveBeenCalled();
  });

  it('respeita o bloqueio de contato da conversa: salva, mas não leva o resumo ao campo de mensagem', async () => {
    server.history = [savedSimulation()];
    apiMock.apiPost.mockResolvedValue({ success: true, data: savedSimulation({ id: 'sim-2' }) });
    const onUseInMessage = vi.fn(() => true);
    const user = userEvent.setup({ delay: null });
    renderCard({ onUseInMessage, messageBlock: { title: 'Pediu para não ser contatado', description: 'Não dá para iniciar conversa com este contato.' } });
    const dialog = await openDialog(user);

    expect(within(dialog).getByRole('button', { name: 'Salvar e levar à mensagem' })).toBeDisabled();
    expect(within(dialog).getByText(/Pediu para não ser contatado\./)).toBeInTheDocument();
    expect(within(dialog).getByText(/O resumo não pode ser levado ao campo de mensagem; a simulação pode ser salva\./)).toBeInTheDocument();
    expect(await within(dialog).findByRole('button', { name: /Levar à mensagem: simulação de/ })).toBeDisabled();

    await user.click(within(dialog).getByRole('button', { name: 'Salvar simulação' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent('Simulação salva.');
    expect(onUseInMessage).not.toHaveBeenCalled();
  });

  it('fora de uma conversa (CRM, cadastro): não há "levar à mensagem"; o histórico oferece copiar o resumo', async () => {
    server.history = [savedSimulation()];
    const user = userEvent.setup({ delay: null });
    renderCard();
    const dialog = await openDialog(user);

    expect(within(dialog).queryByRole('button', { name: 'Salvar e levar à mensagem' })).not.toBeInTheDocument();
    expect(await within(dialog).findByRole('button', { name: /Copiar resumo: simulação de/ })).toBeEnabled();
  });
});

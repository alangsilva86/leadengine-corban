/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockUseWhatsAppInstances, outreachApi, launcherApi, authUser } = vi.hoisted(() => ({
  mockUseWhatsAppInstances: vi.fn(),
  outreachApi: {
    fetchOutreachSettings: vi.fn(),
    fetchFirstMessagePreview: vi.fn(),
    fetchContactConsentState: vi.fn(),
    checkSuppression: vi.fn(),
  },
  launcherApi: { findContactByPhone: vi.fn() },
  authUser: { current: null },
}));

vi.mock('@/features/whatsapp/hooks/useWhatsAppInstances.jsx', () => ({
  __esModule: true,
  default: (...args) => mockUseWhatsAppInstances(...args),
}));

vi.mock('@/features/outreach/api.js', () => outreachApi);

vi.mock('@/features/chat/hooks/useManualConversationLauncher.js', async (importOriginal) => ({
  ...(await importOriginal()),
  findContactByPhone: (...args) => launcherApi.findContactByPhone(...args),
}));

vi.mock('../../hooks/useOptionalAuthUser.js', () => ({
  __esModule: true,
  default: () => authUser.current,
}));

let ManualConversationDialog;

// Prévia da API para contato cadastrado: campos sem valor voltam como "[motivo]" (services/outreach/content.ts).
const TEMPLATE =
  'Olá Maria, aqui é Ana, da Crédito Fácil (CNPJ 11.222.333/0001-81), correspondente bancário do Banco X. Estou falando com você porque [motivo]. Recebemos seu contato por [origem]. Se não quiser receber nossas mensagens, responda SAIR.';

// Modelo das configurações (GET /api/outreach/settings, legível por todos os perfis).
const SETTINGS = {
  enabled: true,
  identity: { companyName: 'Crédito Fácil', cnpj: '11.222.333/0001-81', partnerBank: 'Banco X' },
  firstMessageTemplate:
    'Olá{{nome}}, aqui é {{agente}}, da {{empresa}} (CNPJ {{cnpj}}), correspondente bancário do {{banco}}. Estou falando com você porque {{motivo}}. Recebemos seu contato por {{origem}}. Se não quiser receber nossas mensagens, responda SAIR.',
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const renderDialog = (props = {}) =>
  render(
    <MemoryRouter>
      <ManualConversationDialog open onOpenChange={() => {}} onSubmit={vi.fn()} onSuccess={vi.fn()} {...props} />
    </MemoryRouter>,
  );

const selectInstance = async (user, name = 'Instância A') => {
  await user.click(screen.getByRole('combobox', { name: /número de whatsapp/i }));
  await user.click(await screen.findByRole('option', { name }));
};

const fillConsent = async (user) => {
  await user.type(screen.getByLabelText(/onde o contato foi obtido/i), 'Formulário do site');
  await user.type(screen.getByLabelText(/data da autorização/i), '2026-11-20');
  await user.type(screen.getByLabelText(/o que a pessoa autorizou/i), 'Aceito receber contato pelo WhatsApp.');
  await user.click(screen.getByRole('radio', { name: 'Não' }));
};

// Fluxos longos com userEvent (digitação, seletor, atraso da consulta): folga para a suíte rodando em paralelo.
describe('ManualConversationDialog', { timeout: 20_000 }, () => {
  beforeEach(async () => {
    vi.resetModules();
    authUser.current = { id: 'u0', name: 'Ana', role: 'AGENT' };
    mockUseWhatsAppInstances.mockReset();
    mockUseWhatsAppInstances.mockReturnValue({
      instances: [{ id: 'connected-1', name: 'Instância A', connected: true }],
      loadInstances: vi.fn(),
    });
    outreachApi.fetchOutreachSettings.mockResolvedValue(SETTINGS);
    outreachApi.fetchFirstMessagePreview.mockImplementation(async ({ motivo }) => ({
      text: motivo ? TEMPLATE.replace('[motivo]', motivo) : TEMPLATE,
      companyName: null,
      compliance: null,
    }));
    outreachApi.fetchContactConsentState.mockResolvedValue({ items: [], isInssBeneficiary: null, inssBenefitGrantedAt: null });
    outreachApi.checkSuppression.mockResolvedValue({ suppressed: false, entries: [] });
    launcherApi.findContactByPhone.mockResolvedValue(null);
    ManualConversationDialog = (await import('../ManualConversationDialog.jsx')).default;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('carrega os números uma vez por abertura, mesmo quando loadInstances muda de identidade', async () => {
    const calls = [];
    // Cada render devolve uma função nova (como o hook real faz depois de cada carga).
    mockUseWhatsAppInstances.mockImplementation(() => ({
      instances: [{ id: 'connected-1', name: 'Instância A', connected: true }],
      loadInstances: (options) => {
        calls.push(options);
        return Promise.resolve();
      },
    }));
    const { rerender } = renderDialog();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Telefone'), '11');
    rerender(
      <MemoryRouter>
        <ManualConversationDialog open onOpenChange={() => {}} onSubmit={vi.fn()} onSuccess={vi.fn()} />
      </MemoryRouter>,
    );
    expect(calls).toEqual([{ forceRefresh: true }]);
  });

  it('renderiza apenas instâncias conectadas no seletor', async () => {
    mockUseWhatsAppInstances.mockReturnValue({
      instances: [
        { id: 'connected-1', name: 'Instância A', connected: true },
        { id: 'connected-2', displayId: 'inst-002', status: 'connected' },
        { id: 'pending-3', name: 'Pendente', status: 'connecting' },
      ],
      loadInstances: vi.fn(),
    });
    renderDialog();

    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: /número de whatsapp/i }));
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Instância A', 'inst-002']);
  });

  it('pré-preenche a mensagem com o modelo, confere ao vivo e envia consentimento + INSS', async () => {
    const onSubmit = vi.fn().mockResolvedValue({ ticketId: 't-1' });
    const onSuccess = vi.fn();
    renderDialog({ onSubmit, onSuccess });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    await selectInstance(user);
    await user.type(screen.getByLabelText(/motivo do contato/i), 'você pediu uma simulação');
    await fillConsent(user);

    const message = screen.getByLabelText(/mensagem inicial/i);
    await waitFor(() => expect(message.value).toContain('porque você pediu uma simulação'), { timeout: 2000 });
    // Contato novo: a mensagem é montada a partir do modelo das configurações (a prévia da API exige contactId).
    expect(outreachApi.fetchFirstMessagePreview).not.toHaveBeenCalled();
    expect(message.value).toMatch(/^Olá, aqui é Ana, da Crédito Fácil \(CNPJ 11\.222\.333\/0001-81\), correspondente bancário do Banco X\./);
    // {{origem}} vem da origem informada no consentimento.
    expect(message.value).toContain('Recebemos seu contato por Formulário do site.');

    const checklist = screen.getByRole('list', { name: /conferência da primeira mensagem/i });
    expect(checklist).toHaveAttribute('aria-live', 'polite');
    expect(within(checklist).getAllByRole('listitem').every((item) => item.dataset.state === 'ok')).toBe(true);

    const send = screen.getByRole('button', { name: /^enviar$/i });
    expect(send).toBeEnabled();
    await user.click(send);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0][0];
    expect(payload).toMatchObject({
      phone: '+11999991234',
      instanceId: 'connected-1',
      consent: {
        legalBasis: 'CONSENT',
        sourceType: 'DIRECT',
        source: 'Formulário do site',
        consentText: 'Aceito receber contato pelo WhatsApp.',
        collectedAt: expect.any(String),
      },
      inss: { isInssBeneficiary: false, inssBenefitGrantedAt: null },
    });
    expect(payload.message).toContain('responda SAIR');
    expect(onSuccess).toHaveBeenCalledWith({ ticketId: 't-1' }, payload);
  });

  it('desabilita Enviar enquanto a conferência não passa', async () => {
    outreachApi.fetchOutreachSettings.mockResolvedValue({ enabled: true, identity: { companyName: 'Crédito Fácil' } });
    renderDialog();
    const user = userEvent.setup();

    await selectInstance(user);
    const message = screen.getByLabelText(/mensagem inicial/i);
    await user.type(message, 'Oi! Veja www.oferta.com.br');

    const send = screen.getByRole('button', { name: /^enviar$/i });
    expect(send).toBeDisabled();
    expect(screen.getByText(/Inclua o nome da empresa/)).toBeInTheDocument();

    await user.clear(message);
    await user.type(message, 'Olá, aqui é a Crédito Fácil. Se não quiser receber, responda SAIR.');
    expect(send).toBeEnabled();
  });

  it('bloqueia beneficiário do INSS com menos de 180 dias ou consentimento de parceiro', async () => {
    renderDialog();
    const user = userEvent.setup();

    await user.click(screen.getByRole('radio', { name: /parceiro/i }));
    await user.click(screen.getByRole('radio', { name: 'Sim' }));
    const recent = new Date();
    recent.setDate(recent.getDate() - 10);
    const pad = (value) => String(value).padStart(2, '0');
    await user.type(
      screen.getByLabelText(/data de concessão do benefício/i),
      `${recent.getFullYear()}-${pad(recent.getMonth() + 1)}-${pad(recent.getDate())}`,
    );

    expect(await screen.findByText(/180 dias após a concessão/)).toBeInTheDocument();
    expect(screen.getByText(/diretamente à sua empresa/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^enviar$/i })).toBeDisabled();
  });

  it('mostra campos pendentes ao tentar enviar sem o consentimento', async () => {
    const onSubmit = vi.fn();
    outreachApi.fetchOutreachSettings.mockResolvedValue({
      ...SETTINGS,
      firstMessageTemplate: 'Olá{{nome}}, aqui é a {{empresa}}. Se não quiser receber nossas mensagens, responda SAIR.',
    });
    renderDialog({ onSubmit });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    await selectInstance(user);
    await waitFor(() => expect(screen.getByLabelText(/mensagem inicial/i).value).toContain('SAIR'), { timeout: 2000 });
    // O envio espera a conferência do telefone (cadastro, autorização e listas de não contato).
    const send = screen.getByRole('button', { name: /^enviar$/i });
    await waitFor(() => expect(send).toBeEnabled(), { timeout: 2000 });
    expect(screen.queryByText('Conferindo o contato…')).not.toBeInTheDocument();
    await user.click(send);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(await screen.findByText('Conte onde o contato foi obtido.')).toBeInTheDocument();
    expect(screen.getByText('Responda se o contato é beneficiário do INSS.')).toBeInTheDocument();
  });

  it('usa a autorização já registrada do contato', async () => {
    launcherApi.findContactByPhone.mockResolvedValue({ id: 'c-1', phone: '+5511999991234' });
    outreachApi.fetchContactConsentState.mockResolvedValue({
      items: [
        { id: 'k1', legalBasis: 'CONSENT', sourceType: 'DIRECT', source: 'Loja', collectedAt: '2026-10-01T12:00:00Z', consentText: 'ok', createdAt: '2026-10-01T12:00:00Z' },
      ],
      // O INSS vem da rota de consentimentos e pré-preenche a resposta.
      isInssBeneficiary: false,
      inssBenefitGrantedAt: null,
    });
    const onSubmit = vi.fn().mockResolvedValue({});
    renderDialog({ onSubmit });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    expect(await screen.findByText('Consentimento já registrado', {}, { timeout: 2000 })).toBeInTheDocument();
    await selectInstance(user);
    await user.type(screen.getByLabelText(/motivo do contato/i), 'você pediu uma simulação');
    await waitFor(() => expect(outreachApi.fetchFirstMessagePreview).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c-1' })), {
      timeout: 2000,
    });
    // {{origem}} vem da autorização já registrada ("Loja").
    await waitFor(() => expect(screen.getByLabelText(/mensagem inicial/i).value).toContain('Recebemos seu contato por Loja.'), {
      timeout: 2000,
    });
    await user.click(screen.getByRole('button', { name: /^enviar$/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ consent: null, inss: { isInssBeneficiary: false } });
  });

  const LEGITIMATE_INTEREST_RECORD = {
    id: 'li-1',
    legalBasis: 'LEGITIMATE_INTEREST',
    sourceType: 'PARTNER',
    source: 'Margens (legítimo interesse) · vínculo vin_001 · convênio Governo de Teste [conv_go] · margem lida em 24/11/2026',
    collectedAt: '2026-11-24T12:00:00Z',
    consentText: 'Base legal: legítimo interesse.',
    createdAt: '2026-11-24T13:30:00Z',
    margensLegitimateInterest: true,
    validForCurrentPhone: true,
    revokedAt: null,
  };

  it('lead do Margens com legítimo interesse ligado pela empresa: dispensa o aceite, com rótulo próprio', async () => {
    launcherApi.findContactByPhone.mockResolvedValue({ id: 'c-1', phone: '+5511999991234' });
    outreachApi.fetchContactConsentState.mockResolvedValue({
      items: [LEGITIMATE_INTEREST_RECORD],
      isInssBeneficiary: false,
      inssBenefitGrantedAt: null,
      legitimateInterestEnabled: true,
    });
    const onSubmit = vi.fn().mockResolvedValue({});
    renderDialog({ onSubmit });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    expect(await screen.findByText('Legítimo interesse (Margens)', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByText(/não é preciso registrar aceite/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/onde o contato foi obtido/i)).not.toBeInTheDocument();
    await selectInstance(user);
    await user.type(screen.getByLabelText(/motivo do contato/i), 'você tem margem disponível');
    // A proveniência do registro não vai para a mensagem ao cliente: {{origem}} fica para o atendente preencher.
    await waitFor(() => expect(screen.getByLabelText(/mensagem inicial/i).value).toContain('porque você tem margem disponível'), {
      timeout: 2000,
    });
    expect(screen.getByLabelText(/mensagem inicial/i).value).not.toContain('vin_001');
    const message = screen.getByLabelText(/mensagem inicial/i);
    await user.clear(message);
    await user.type(message, 'Olá Maria, aqui é Ana, da Crédito Fácil. Se não quiser receber nossas mensagens, responda SAIR.');
    await user.click(screen.getByRole('button', { name: /^enviar$/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ consent: null });
  });

  it('com o legítimo interesse desligado na empresa, o registro não dispensa o aceite', async () => {
    launcherApi.findContactByPhone.mockResolvedValue({ id: 'c-1', phone: '+5511999991234' });
    outreachApi.fetchContactConsentState.mockResolvedValue({
      items: [LEGITIMATE_INTEREST_RECORD],
      isInssBeneficiary: false,
      inssBenefitGrantedAt: null,
      legitimateInterestEnabled: false,
    });
    renderDialog();
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    await waitFor(() => expect(outreachApi.fetchContactConsentState).toHaveBeenCalledWith('c-1'), { timeout: 2000 });
    await waitFor(() => expect(screen.queryByText('Conferindo o contato…')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(screen.queryByText('Legítimo interesse (Margens)')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/onde o contato foi obtido/i)).toBeInTheDocument();
  });

  it('ao trocar o telefone, não reaproveita a autorização nem o INSS do contato anterior', async () => {
    launcherApi.findContactByPhone.mockImplementation(async (digits) =>
      digits.endsWith('1234') ? { id: 'c-1', phone: '+5511999991234' } : null,
    );
    outreachApi.fetchContactConsentState.mockResolvedValue({
      items: [
        { id: 'k1', legalBasis: 'CONSENT', sourceType: 'DIRECT', source: 'Loja', collectedAt: '2026-10-01T12:00:00Z', consentText: 'ok', createdAt: '2026-10-01T12:00:00Z' },
      ],
      isInssBeneficiary: false,
      inssBenefitGrantedAt: null,
    });
    renderDialog();
    const user = userEvent.setup();

    const phone = screen.getByLabelText(/telefone/i);
    await user.type(phone, '(11) 99999-1234');
    expect(await screen.findByText('Consentimento já registrado', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Não' })).toBeChecked();

    // Outro número: na hora (antes do atraso da consulta) some a autorização do contato anterior e o envio espera.
    await user.clear(phone);
    await user.type(phone, '(11) 98888-5678');
    expect(screen.queryByText('Consentimento já registrado')).not.toBeInTheDocument();
    expect(screen.getByText('Conferindo o contato…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^enviar$/i })).toBeDisabled();

    // Contato novo: o INSS preenchido automaticamente volta a ficar em branco.
    await waitFor(() => expect(screen.queryByText('Conferindo o contato…')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(screen.getByRole('radio', { name: 'Não' })).not.toBeChecked();
    expect(screen.getByLabelText(/onde o contato foi obtido/i)).toBeInTheDocument();
  });

  it('não sobrescreve o INSS que o atendente marcou quando o contato é encontrado', async () => {
    launcherApi.findContactByPhone.mockResolvedValue({ id: 'c-1', phone: '+5511999991234' });
    outreachApi.fetchContactConsentState.mockResolvedValue({ items: [], isInssBeneficiary: false, inssBenefitGrantedAt: null });
    renderDialog();
    const user = userEvent.setup();

    await user.click(screen.getByRole('radio', { name: 'Sim' }));
    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    await waitFor(() => expect(outreachApi.fetchContactConsentState).toHaveBeenCalledWith('c-1'), { timeout: 2000 });
    await waitFor(() => expect(screen.queryByText('Conferindo o contato…')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(screen.getByRole('radio', { name: 'Sim' })).toBeChecked();
  });

  it('pede autorização posterior ao pedido de saída antes de chamar a API', async () => {
    outreachApi.checkSuppression.mockResolvedValue({
      suppressed: true,
      entries: [{ id: 'o1', reason: 'OPT_OUT', createdAt: new Date(2026, 10, 22, 15).toISOString() }],
    });
    const onSubmit = vi.fn();
    renderDialog({ onSubmit });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    expect(await screen.findByText('Este contato pediu para não receber mensagens', {}, { timeout: 2000 })).toBeInTheDocument();
    await selectInstance(user);
    await user.type(screen.getByLabelText(/motivo do contato/i), 'você pediu uma simulação');
    await fillConsent(user); // autorização de 20/11, antes do "SAIR" de 22/11
    await user.click(screen.getByRole('checkbox', { name: /pediu para voltar a receber/i }));
    await waitFor(() => expect(screen.getByLabelText(/mensagem inicial/i).value).toContain('porque você pediu'), { timeout: 2000 });
    await user.click(screen.getByRole('button', { name: /^enviar$/i }));

    expect(await screen.findByText(/precisa ser de 22\/11\/2026 ou depois/)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('bloqueia números na lista de não contato', async () => {
    outreachApi.checkSuppression.mockResolvedValue({ suppressed: true, entries: [{ id: 's1', reason: 'NAO_ME_PERTURBE' }] });
    renderDialog();
    const user = userEvent.setup();

    await user.type(screen.getByLabelText(/telefone/i), '(11) 99999-1234');
    expect(await screen.findByText('Número na lista de não contato', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByText('Motivo: lista Não Me Perturbe')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^enviar$/i })).toBeDisabled();
  });

  it('explica quando iniciar conversas está desativado e leva o admin às configurações', async () => {
    outreachApi.fetchOutreachSettings.mockResolvedValue({ enabled: false });
    authUser.current = { id: 'u1', role: 'ADMIN' };
    renderDialog();

    expect(await screen.findByText('Iniciar conversas está desativado')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /abrir proteção do whatsapp/i })).toHaveAttribute('href', '/settings/outreach');
    expect(screen.queryByRole('button', { name: /^enviar$/i })).not.toBeInTheDocument();
  });

  it('pede para um administrador ativar quando o atendente não é admin', async () => {
    outreachApi.fetchOutreachSettings.mockResolvedValue({ enabled: false });
    authUser.current = { id: 'u2', role: 'AGENT' };
    renderDialog();

    expect(await screen.findByText(/Peça a um administrador/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /abrir proteção/i })).not.toBeInTheDocument();
  });

  it('exibe o bloqueio retornado pela API com o porquê e o horário', () => {
    const error = Object.assign(new Error('Fora do horário'), {
      status: 409,
      payload: {
        success: false,
        error: { code: 'OUTSIDE_CONTACT_HOURS', message: 'Fora do horário', details: { nextWindowAt: '2026-11-30T12:00:00.000Z' } },
      },
    });
    renderDialog({ error });

    expect(screen.getByText('Fora do horário de contato')).toBeInTheDocument();
    expect(screen.getByText(/^Próxima janela: /)).toBeInTheDocument();
  });

  it('exibe o erro retornado pela mutação', () => {
    renderDialog({ error: new Error('Falha ao iniciar a conversa') });
    expect(screen.getByText('Falha ao iniciar a conversa')).toBeInTheDocument();
  });
});

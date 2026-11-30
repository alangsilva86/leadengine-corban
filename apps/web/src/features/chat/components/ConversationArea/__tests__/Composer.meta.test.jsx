/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { Composer } from '../Composer.jsx';
import { describeMetaWindow } from '../../../utils/metaChannel.js';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const NOW = new Date(2026, 10, 30, 9, 20, 0).getTime();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const openWindow = (remainingMs) =>
  describeMetaWindow(
    { channel: 'INSTAGRAM', state: 'OPEN', closesAt: new Date(NOW + remainingMs).toISOString(), canSend: true },
    { now: NOW },
  );

const whatsappSelector = {
  options: [{ id: 'inst-1', label: 'Corban SP', description: '+55 11 99999-0000', status: 'connected', connected: true }],
  selectedId: 'inst-1',
  selectedLabel: 'Corban SP',
  selectedConnected: true,
  requireConnected: true,
  hasInstances: true,
};

let activeQueryClient = null;

const renderComposer = (overrideProps = {}) => {
  const props = {
    ticketId: 'ticket-meta',
    contactName: 'Maria Souza',
    onSend: vi.fn(async () => true),
    onCreateNote: vi.fn(),
    onTyping: vi.fn(),
    aiStreaming: { status: 'idle', onGenerate: vi.fn(), onCancel: vi.fn(), reset: vi.fn(), toolCalls: [], error: null },
    instanceSelector: whatsappSelector,
    ...overrideProps,
  };
  const queryClient = new QueryClient();
  activeQueryClient = queryClient;
  const Wrapper = ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return { ...render(<Composer {...props} />, { wrapper: Wrapper }), props };
};

const metaChannel = (windowInfo, extra = {}) => ({
  channel: 'INSTAGRAM',
  window: windowInfo,
  loading: false,
  contactPhone: '+5511988887777',
  contactId: 'contact-1',
  onCallOnWhatsApp: vi.fn(),
  ...extra,
});

describe('Composer em conversas do Messenger/Instagram', () => {
  afterEach(() => {
    cleanup();
    activeQueryClient?.clear();
    activeQueryClient = null;
    window.sessionStorage.clear();
  });

  it('esconde o número de WhatsApp e os modelos, mantém anexos', () => {
    renderComposer({ metaChannel: metaChannel(openWindow(5 * HOUR)) });

    expect(screen.queryByText(/Enviando por/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Número de envio/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Modelos de mensagem' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anexar arquivo' })).toBeInTheDocument();
  });

  it('no WhatsApp continua mostrando o número e os modelos', () => {
    renderComposer();

    expect(screen.getByText(/Enviando por/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Modelos de mensagem' })).toBeInTheDocument();
    expect(screen.queryByTestId('meta-window-indicator')).not.toBeInTheDocument();
  });

  it('"/" não oferece modelos de mensagem no Instagram', async () => {
    const user = userEvent.setup();
    renderComposer({ metaChannel: metaChannel(openWindow(5 * HOUR)) });

    await user.type(screen.getByRole('textbox', { name: /Mensagem para/ }), '/');
    expect(screen.queryByText('Modelos de mensagem')).not.toBeInTheDocument();
    expect(screen.getByText('Escrever nota interna')).toBeInTheDocument();
  });

  it.each([
    [5 * HOUR + 12 * MIN, 'success', 'Janela aberta · responda até 14:32 (5h12)'],
    [HOUR + 30 * MIN, 'warning', 'Janela aberta · responda até 10:50 (1h30)'],
    [20 * MIN, 'danger', 'Janela aberta · responda até 09:40 (20 min)'],
  ])('janela aberta com %i ms restantes: tom %s', (remaining, tone, text) => {
    renderComposer({ metaChannel: metaChannel(openWindow(remaining)) });

    const chip = screen.getByTestId('meta-window-indicator');
    expect(chip).toHaveAttribute('role', 'status');
    expect(chip).toHaveAttribute('data-tone', tone);
    expect(chip).toHaveTextContent(text);
    // Texto para leitor de tela sem a contagem (que muda a cada minuto).
    expect(chip.querySelector('.sr-only')).toHaveTextContent(/^Janela de resposta aberta\. Responda até \d\d:\d\d\.$/);
    expect(screen.getByRole('button', { name: /Enviar/ })).toBeInTheDocument();
  });

  it('HUMAN_AGENT: "Só respostas manuais até 05/12" e o envio segue liberado', async () => {
    const user = userEvent.setup();
    const windowInfo = describeMetaWindow(
      { channel: 'MESSENGER', state: 'HUMAN_AGENT', humanAgentUntil: new Date(2026, 11, 5, 9).toISOString(), canSend: true },
      { now: NOW },
    );
    const { props } = renderComposer({ metaChannel: metaChannel(windowInfo, { channel: 'MESSENGER' }) });

    const chip = screen.getByTestId('meta-window-indicator');
    expect(chip).toHaveAttribute('data-state', 'human_agent');
    expect(chip).toHaveTextContent('Só respostas manuais até 05/12');

    await user.type(screen.getByRole('textbox', { name: /Mensagem para/ }), 'Oi, Maria');
    await user.click(screen.getByRole('button', { name: /Enviar/ }));
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({ content: 'Oi, Maria' }));
  });

  it('CLOSED: bloqueia a resposta, explica e oferece "Chamar no WhatsApp"', async () => {
    const user = userEvent.setup();
    const closed = describeMetaWindow({ channel: 'INSTAGRAM', state: 'CLOSED', canSend: false }, { now: NOW });
    const meta = metaChannel(closed);
    renderComposer({ metaChannel: meta });

    expect(screen.getByText('Janela de resposta fechada')).toBeInTheDocument();
    expect(
      screen.getByText(/Você só pode responder pelo Instagram quando o cliente escrever de novo\./),
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Mensagem para/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Enviar$/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Chamar no WhatsApp' }));
    expect(meta.onCallOnWhatsApp).toHaveBeenCalledTimes(1);

    // Notas internas continuam liberadas.
    await user.click(screen.getByRole('tab', { name: /Nota interna/ }));
    expect(screen.getByRole('textbox', { name: 'Nota interna para a equipe' })).toBeInTheDocument();
  });

  it('CLOSED sem telefone: não mostra "Chamar no WhatsApp"', () => {
    const closed = describeMetaWindow({ channel: 'MESSENGER', state: 'CLOSED', canSend: false }, { now: NOW });
    renderComposer({ metaChannel: metaChannel(closed, { channel: 'MESSENGER', contactPhone: null }) });

    expect(screen.getByText(/Você só pode responder pelo Messenger/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chamar no WhatsApp' })).not.toBeInTheDocument();
  });

  it('CLOSED sem o fluxo de nova conversa: leva ao contato', () => {
    const closed = describeMetaWindow({ channel: 'INSTAGRAM', state: 'CLOSED', canSend: false }, { now: NOW });
    renderComposer({ metaChannel: metaChannel(closed, { onCallOnWhatsApp: null }) });

    expect(screen.getByRole('link', { name: 'Chamar no WhatsApp' })).toHaveAttribute('href', '/contacts/contact-1');
  });

  it('não repete o aviso META_WINDOW_CLOSED quando o composer já explica a janela fechada', () => {
    const closed = describeMetaWindow({ channel: 'INSTAGRAM', state: 'CLOSED', canSend: false }, { now: NOW });
    renderComposer({
      metaChannel: metaChannel(closed),
      notice: { code: 'META_WINDOW_CLOSED', title: 'Aviso duplicado', description: 'x', tone: 'policy' },
    });
    expect(screen.queryByText('Aviso duplicado')).not.toBeInTheDocument();
  });

  it('mostra o erro META_SEND_FAILED com o link de ajuda', () => {
    renderComposer({
      metaChannel: metaChannel(openWindow(5 * HOUR)),
      notice: {
        code: 'META_SEND_FAILED',
        title: 'A conexão com a Página expirou',
        description: 'Peça a um administrador para reconectar.',
        tone: 'error',
        actionLabel: 'Ver como resolver',
        actionHref: 'https://example.com/ajuda',
      },
    });
    expect(screen.getByRole('alert')).toHaveTextContent('A conexão com a Página expirou');
    const link = screen.getByRole('link', { name: 'Ver como resolver' });
    expect(link).toHaveAttribute('href', 'https://example.com/ajuda');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('sem dado da janela (carregando) não bloqueia', () => {
    renderComposer({ metaChannel: metaChannel(null, { loading: true }) });
    expect(screen.getByText('Verificando a janela de resposta…')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Mensagem para/ })).toBeInTheDocument();
  });
});

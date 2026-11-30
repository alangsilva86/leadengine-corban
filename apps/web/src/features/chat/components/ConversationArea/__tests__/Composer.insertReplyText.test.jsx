/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { createRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { Composer } from '../Composer.jsx';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SUMMARY = 'Simulação de empréstimo consignado:\n• Valor liberado estimado: R$ 15.099,52';

const renderComposer = (overrides = {}) => {
  const ref = createRef();
  const props = { ticketId: 'ticket-1', contactName: 'Maria Teste', onSend: vi.fn(async () => true), onCreateNote: vi.fn(), onTyping: vi.fn(), ...overrides };
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <Composer ref={ref} {...props} />
    </QueryClientProvider>,
  );
  return { ref, props };
};

const replyInput = () => screen.getByRole('textbox', { name: /Mensagem para/ });

/** `insertReplyText`: por onde o resumo de uma simulação chega ao campo de resposta. */
describe('Composer.insertReplyText', () => {
  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
  });

  it('preenche o campo de resposta para o atendente revisar — e NÃO envia', async () => {
    const { ref, props } = renderComposer();
    const user = userEvent.setup();

    let accepted;
    act(() => {
      accepted = ref.current.insertReplyText(SUMMARY);
    });

    expect(accepted).toBe(true);
    expect(replyInput()).toHaveValue(SUMMARY);
    expect(props.onSend).not.toHaveBeenCalled();
    expect(props.onCreateNote).not.toHaveBeenCalled();
    // O envio continua sendo um gesto do atendente.
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Enviar' }));
    expect(props.onSend).toHaveBeenCalledTimes(1);
    expect(props.onSend).toHaveBeenCalledWith(expect.objectContaining({ content: SUMMARY }));
  });

  it('não apaga o que o atendente já tinha escrito: o resumo entra depois, com uma linha em branco', async () => {
    const { ref, props } = renderComposer();
    const user = userEvent.setup();
    await user.type(replyInput(), 'Oi, Maria! Segue o que você pediu:');

    act(() => {
      ref.current.insertReplyText(SUMMARY);
    });

    expect(replyInput()).toHaveValue(`Oi, Maria! Segue o que você pediu:\n\n${SUMMARY}`);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it('com a nota interna aberta: o resumo vai para a RESPOSTA (nunca vira nota) e a nota fica como estava', async () => {
    const { ref, props } = renderComposer();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: /Nota interna/ }));
    await user.type(screen.getByRole('textbox', { name: 'Nota interna para a equipe' }), 'lembrar de pedir o contracheque');

    act(() => {
      ref.current.insertReplyText(SUMMARY);
    });

    expect(screen.getByRole('tab', { name: 'Responder' })).toHaveAttribute('aria-selected', 'true');
    expect(replyInput()).toHaveValue(SUMMARY);
    expect(props.onCreateNote).not.toHaveBeenCalled();
    await user.click(screen.getByRole('tab', { name: /Nota interna/ }));
    expect(screen.getByRole('textbox', { name: 'Nota interna para a equipe' })).toHaveValue('lembrar de pedir o contracheque');
  });

  it('respeita o bloqueio de contato: não escreve nada e devolve false', () => {
    const { ref, props } = renderComposer({
      contactBlock: { title: 'Óbito informado', description: 'Mensagens para este contato estão bloqueadas.' },
    });

    let accepted;
    act(() => {
      accepted = ref.current.insertReplyText(SUMMARY);
    });

    expect(accepted).toBe(false);
    expect(screen.queryByRole('textbox', { name: /Mensagem para/ })).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem('inbox:draft:ticket-1')).toBeNull();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it('ignora texto vazio', () => {
    const { ref } = renderComposer();
    let accepted;
    act(() => {
      accepted = ref.current.insertReplyText('   ');
    });
    expect(accepted).toBe(false);
    expect(replyInput()).toHaveValue('');
  });
});

/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../hooks/useInstancePresentation.js', () => ({
  __esModule: true,
  default: () => ({ label: 'Corban GO', color: null, phone: null, number: null, known: true }),
}));
vi.mock('@/hooks/use-clipboard.js', () => ({ useClipboard: () => ({ copy: vi.fn() }) }));

import { TooltipProvider } from '@/components/ui/tooltip.jsx';
import { resolveContactRestriction } from '@/features/margens/lib/margins.js';
import { deceasedVinculo, doNotContactVinculo } from '@/features/margens/stories/fixtures.js';

import ContactDetailsPanel from '../ContactDetailsPanel.jsx';
import { resolveComposerContactBlock } from '../ConversationAreaView.jsx';
import { resolveHeaderPrimaryAction } from '../ConversationHeader.jsx';

const ticket = {
  id: 'ticket-1',
  contact: { id: 'contact-1', name: 'Maria Teste da Silva', phone: '+5562999990000' },
  metadata: {},
};

const renderPanel = (props = {}) =>
  render(
    <TooltipProvider>
      <ContactDetailsPanel ticket={ticket} onCall={vi.fn()} onSendSms={vi.fn()} stage="novo" {...props} />
    </TooltipProvider>,
  );

afterEach(() => cleanup());

describe('ContactDetailsPanel: dados do Margens', () => {
  it('contato liberado: oferece ligar e SMS, e o cartão de margem fica logo depois dos dados do contato', () => {
    renderPanel({ margins: <section aria-label="Margem consignável">cartão</section> });

    expect(screen.getByRole('button', { name: 'Ligar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Enviar SMS' })).toBeInTheDocument();
    const card = screen.getByRole('region', { name: 'Margem consignável' });
    const stageTitle = screen.getByRole('heading', { name: 'Etapa do lead' });
    expect(card.compareDocumentPosition(stageTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['pedido de não contato', doNotContactVinculo, 'Pediu para não ser contatado: ligação e SMS ficam indisponíveis.'],
    ['óbito', deceasedVinculo, 'Óbito informado: ligação e SMS ficam indisponíveis.'],
  ])('%s: tira ligar e SMS e diz por quê', (_label, data, note) => {
    renderPanel({ contactRestriction: resolveContactRestriction(data) });

    expect(screen.queryByRole('button', { name: 'Ligar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enviar SMS' })).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(note);
    // Consultar o cadastro continua possível.
    expect(screen.getByRole('link', { name: 'Abrir contato' })).toBeInTheDocument();
  });

  it('mostra a origem Margens com a data e a proveniência dos dados de contato', () => {
    renderPanel({
      leadOrigin: { label: 'Margens', sinceLabel: '18/03/2027' },
      contactProvenance: ['Base cadastral Exemplo · obtido em 18/03/2027 · vale até 16/06/2027'],
    });

    expect(screen.getByText('Margens · desde 18/03/2027')).toBeInTheDocument();
    expect(screen.getByText('Dados de contato')).toBeInTheDocument();
    expect(screen.getByText('Base cadastral Exemplo · obtido em 18/03/2027 · vale até 16/06/2027')).toBeInTheDocument();
  });
});

describe('bloqueio do campo de resposta pelo contato', () => {
  const open = { state: 'open', isOpen: true };
  const closed = { state: 'closed', isOpen: false };
  const none = { state: 'none', isOpen: false };

  it('sem restrição, nada bloqueia', () => {
    expect(resolveComposerContactBlock(null, closed)).toBeNull();
  });

  it('óbito bloqueia sempre, mesmo com a janela de 24 h aberta', () => {
    const restriction = resolveContactRestriction(deceasedVinculo);
    expect(resolveComposerContactBlock(restriction, open)).toMatchObject({ title: 'Óbito informado' });
    expect(resolveComposerContactBlock(restriction, closed)).toMatchObject({ title: 'Óbito informado' });
  });

  it('pedido de não contato: responder na janela aberta continua liberado; iniciar conversa não', () => {
    const restriction = resolveContactRestriction(doNotContactVinculo);
    expect(resolveComposerContactBlock(restriction, open)).toBeNull();
    expect(resolveComposerContactBlock(restriction, closed)).toMatchObject({ title: 'Pediu para não ser contatado' });
    expect(resolveComposerContactBlock(restriction, none)).toMatchObject({ title: 'Pediu para não ser contatado' });
    // Sem saber o estado da janela, quem decide é a API.
    expect(resolveComposerContactBlock(restriction, null)).toBeNull();
  });

  it('com o contato bloqueado, o cabeçalho deixa de oferecer "Enviar modelo"', () => {
    const base = { ticket: { id: 't1', status: 'OPEN' }, assignee: { id: 'u1' }, aiMode: 'assist', windowState: closed, stage: 'contato', canAssign: true, canTakeOver: false };
    expect(resolveHeaderPrimaryAction({ ...base, canOpenTemplates: true })?.id).toBe('send-template');
    expect(resolveHeaderPrimaryAction({ ...base, canOpenTemplates: false })).toBeNull();
  });
});

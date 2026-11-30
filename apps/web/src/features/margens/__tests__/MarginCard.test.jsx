/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MarginCard, { REFRESH_HELP } from '../components/MarginCard.jsx';
import {
  FIXTURE_NOW,
  buildVinculos,
  deceasedVinculo,
  doNotContactVinculo,
  multipleVinculos,
  noValueVinculo,
  refreshRequestedVinculo,
  singleVinculo,
  staleVinculo,
} from '../stories/fixtures.js';

// Os valores saem com espaço não separável depois de "R$"; o getByText compara o texto com os espaços normalizados.
const renderCard = (props) => render(<MarginCard now={FIXTURE_NOW} {...props} />);

afterEach(() => cleanup());

describe('MarginCard', () => {
  it('não aparece sem vínculo', () => {
    const { container } = renderCard({ data: buildVinculos([]) });
    expect(container).toBeEmptyDOMElement();
    cleanup();
    expect(renderCard({ data: null }).container).toBeEmptyDOMElement();
  });

  it('um vínculo: convênio, órgão, matrícula, situação, admissão, lotação e as margens por produto', () => {
    renderCard({ data: singleVinculo });

    const card = screen.getByRole('region', { name: 'Margem consignável' });
    const vinculo = within(card).getByRole('article', { name: 'Governo do Estado de Goiás' });
    expect(within(vinculo).getByText('Secretaria de Estado da Educação')).toBeInTheDocument();
    expect(within(vinculo).getByText('0012345-6')).toBeInTheDocument();
    expect(within(vinculo).getByText('Ativo')).toBeInTheDocument();
    expect(within(vinculo).getByText('12/03/2010')).toBeInTheDocument();
    expect(within(vinculo).getByText('Colégio Estadual Exemplo')).toBeInTheDocument();

    const [loan, card2] = within(vinculo).getAllByRole('listitem');
    expect(within(loan).getByText('Empréstimo consignado')).toBeInTheDocument();
    // Livre em destaque, depois total e reservada.
    expect(within(loan).getByText('R$ 1.235,05')).toHaveClass('text-lg');
    expect(within(loan).getByText('R$ 1.850,40')).toBeInTheDocument();
    expect(within(loan).getByText('R$ 615,35')).toBeInTheDocument();
    expect(within(loan).getByText(/Competência 03\/2027/)).toBeInTheDocument();
    expect(within(loan).getByText('Lida há 3 dias')).toBeInTheDocument();
    expect(within(card2).getByText('Cartão consignado')).toBeInTheDocument();
    // Sem nada reservado, livre e total coincidem.
    expect(within(card2).getAllByText('R$ 462,60')).toHaveLength(2);
    expect(within(card2).getByText('R$ 0,00')).toBeInTheDocument();

    // Leitura recente e contato liberado: sem avisos.
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('vários vínculos: um bloco para cada, com as próprias margens', () => {
    renderCard({ data: multipleVinculos });

    expect(screen.getByText('2 vínculos · Margens')).toBeInTheDocument();
    const blocks = screen.getAllByRole('article');
    expect(blocks).toHaveLength(2);
    expect(within(blocks[0]).getByRole('heading', { name: 'Governo do Estado de Goiás' })).toBeInTheDocument();
    expect(within(blocks[1]).getByRole('heading', { name: 'Prefeitura de Goiânia' })).toBeInTheDocument();
    expect(within(blocks[1]).getByText('778899')).toBeInTheDocument();
    expect(within(blocks[1]).getByText('Zerada')).toBeInTheDocument();
    // Lotação não informada no segundo vínculo: o campo some.
    expect(within(blocks[1]).queryByText('Lotação')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Pedir nova leitura' })).toHaveLength(2);
  });

  it('margem lida há mais de 30 dias: mostra a idade e avisa que pode ter mudado', () => {
    renderCard({ data: staleVinculo });

    expect(screen.getByText('Lida há 47 dias')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Leitura com mais de 30 dias: a margem pode ter mudado.');
  });

  it('sem valor: o estado ocupa o lugar da margem livre', () => {
    renderCard({ data: noValueVinculo });

    for (const label of ['Zerada', 'Negativa', 'Bloqueada', 'Não oferecida', 'Não exibida']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // Negativa mantém o valor como detalhe.
    expect(screen.getByText('-R$ 35,10')).toBeInTheDocument();
    expect(screen.getByText('O portal não mostrou esta margem na leitura.')).toBeInTheDocument();
    expect(screen.queryByText('livre')).not.toBeInTheDocument();
  });

  it('vínculo sem margem lida mostra o estado vazio', () => {
    const data = buildVinculos([{ ...singleVinculo.items[0], margins: [] }]);
    renderCard({ data });
    expect(screen.getByText('Nenhuma margem lida para este vínculo.')).toBeInTheDocument();
  });

  it('pedido de não contato: avisa, marca o vínculo e não oferece nova leitura', () => {
    renderCard({ data: doNotContactVinculo, onRequestRefresh: vi.fn() });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Pediu para não ser contatado');
    expect(alert).toHaveTextContent('Não inicie conversas nem ligue.');
    expect(screen.getByText('Não contatar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /nova leitura/i })).not.toBeInTheDocument();
  });

  it('óbito: aviso definitivo e sem ações', () => {
    renderCard({ data: deceasedVinculo, onRequestRefresh: vi.fn() });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Óbito informado em \d{2}\/\d{2}\/2027/);
    expect(alert).toHaveTextContent('o bloqueio não pode ser desfeito');
    expect(screen.getAllByText('Óbito informado').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('pedir nova leitura: explica quem executa e chama o pedido com o vínculo', async () => {
    const onRequestRefresh = vi.fn();
    const user = userEvent.setup({ delay: null });
    renderCard({ data: singleVinculo, onRequestRefresh });

    expect(screen.getByText(REFRESH_HELP)).toBeInTheDocument();
    expect(REFRESH_HELP).toMatch(/operação do Margens/);
    expect(REFRESH_HELP).toMatch(/Não é imediato/);
    await user.click(screen.getByRole('button', { name: 'Pedir nova leitura' }));
    expect(onRequestRefresh).toHaveBeenCalledWith(expect.objectContaining({ id: 'vinc-1' }));
  });

  it('pedido já feito (refreshRequestedAt): mostra quando e tira o botão', () => {
    renderCard({ data: refreshRequestedVinculo, onRequestRefresh: vi.fn() });

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(/Nova leitura pedida em \d{2}\/\d{2} às \d{2}:\d{2}/);
    expect(status).toHaveTextContent('operação do Margens');
    expect(screen.queryByRole('button', { name: /nova leitura/i })).not.toBeInTheDocument();
  });

  it('409: mensagem clara de que já existe um pedido', () => {
    renderCard({ data: singleVinculo, onRequestRefresh: vi.fn(), refreshFeedback: { 'vinc-1': { status: 'conflict' } } });

    expect(screen.getByRole('alert')).toHaveTextContent('Já existe um pedido de nova leitura para este vínculo nas últimas 24 h.');
    expect(screen.queryByRole('button', { name: /nova leitura/i })).not.toBeInTheDocument();
  });

  it('erro ao carregar: explica e deixa tentar de novo; 404 some', async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup({ delay: null });
    renderCard({ data: null, status: 'error', error: { status: 500, message: 'Internal Server Error' }, onRetry });

    expect(screen.getByRole('alert')).toHaveTextContent('Não foi possível carregar os vínculos e as margens.');
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    cleanup();
    const { container } = renderCard({ data: null, status: 'error', error: { status: 404 } });
    expect(container).toBeEmptyDOMElement();
  });

  it('ponto de encaixe por produto recebe vínculo e margem', () => {
    const renderMarginAction = vi.fn(({ margin }) => <button type="button">Simular {margin.product}</button>);
    renderCard({ data: singleVinculo, renderMarginAction });

    expect(screen.getByRole('button', { name: 'Simular PAYROLL_LOAN' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Simular CREDIT_CARD' })).toBeInTheDocument();
    expect(renderMarginAction).toHaveBeenCalledWith(
      expect.objectContaining({ vinculo: expect.objectContaining({ id: 'vinc-1' }), view: expect.objectContaining({ usable: true }), restriction: null }),
    );
  });
});

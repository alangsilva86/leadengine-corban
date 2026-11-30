import { useState } from 'react';

import { Button } from '@/components/ui/button.jsx';

import MarginCard from '../components/MarginCard.jsx';
import {
  FIXTURE_NOW,
  deceasedVinculo,
  doNotContactVinculo,
  multipleVinculos,
  noValueVinculo,
  refreshRequestedVinculo,
  singleVinculo,
  staleVinculo,
} from './fixtures.js';

const meta = {
  title: 'Features/Margens/MarginCard',
  component: MarginCard,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Cartão de margem consignável do contato (dados encaminhados pelo Margens): um bloco por vínculo e uma linha por produto. Aparece no painel do contato ao lado da conversa, no painel do lead e no detalhe do contato. Sem vínculo, não renderiza nada.',
      },
    },
  },
  args: { now: FIXTURE_NOW },
  decorators: [
    (Story) => (
      <div className="w-[320px] rounded-lg border border-border bg-surface p-4">
        <Story />
      </div>
    ),
  ],
};

export default meta;

/** Simula a rota de pedido: grava `refreshRequestedAt` (sucesso) ou devolve o aviso de 409. */
const WithRefresh = ({ data: initial, conflict = false, ...args }) => {
  const [data, setData] = useState(initial);
  const [feedback, setFeedback] = useState({});
  const handleRequest = (vinculo) => {
    if (conflict) {
      setFeedback({ [vinculo.id]: { status: 'conflict' } });
      return;
    }
    setData((current) => ({
      ...current,
      items: current.items.map((item) =>
        item.id === vinculo.id ? { ...item, refreshRequestedAt: new Date(FIXTURE_NOW).toISOString() } : item,
      ),
    }));
  };
  return <MarginCard {...args} data={data} refreshFeedback={feedback} onRequestRefresh={handleRequest} />;
};

export const UmVinculo = { render: (args) => <WithRefresh {...args} data={singleVinculo} /> };

export const VariosVinculos = {
  render: (args) => <WithRefresh {...args} data={multipleVinculos} />,
  parameters: { docs: { description: { story: 'A mesma pessoa com matrícula em dois convênios: cada vínculo tem as próprias margens e o próprio pedido de leitura.' } } },
};

export const MargemVelha = {
  render: (args) => <WithRefresh {...args} data={staleVinculo} />,
  parameters: { docs: { description: { story: 'Leitura com mais de 30 dias: a idade fica em destaque e o cartão avisa que a margem pode ter mudado.' } } },
};

export const SemValor = {
  args: { data: noValueVinculo },
  parameters: { docs: { description: { story: 'Zerada, negativa, bloqueada, não oferecida e não exibida: o estado ocupa o lugar do valor.' } } },
};

export const NaoContatar = {
  args: { data: doNotContactVinculo },
  parameters: { docs: { description: { story: 'Pedido de não contato: aviso no topo, selo no vínculo e sem pedido de nova leitura.' } } },
};

export const Obito = { args: { data: deceasedVinculo } };

export const LeituraPedida = {
  args: { data: refreshRequestedVinculo },
  parameters: { docs: { description: { story: 'Estado depois de recarregar a página: vem de `refreshRequestedAt`.' } } },
};

export const PedidoRecusado = {
  render: (args) => <WithRefresh {...args} data={singleVinculo} conflict />,
  parameters: { docs: { description: { story: 'Clique em "Pedir nova leitura": a API respondeu 409 (já há pedido nas últimas 24 h).' } } },
};

export const ErroAoCarregar = {
  args: { data: null, status: 'error', error: { status: 500, message: 'Internal Server Error' }, onRetry: () => {} },
};

export const ComAcaoPorProduto = {
  args: {
    data: singleVinculo,
    renderMarginAction: ({ view }) =>
      view.usable ? (
        <Button type="button" variant="soft" size="xs" disabled>
          Simular
        </Button>
      ) : null,
  },
  parameters: {
    docs: {
      description: {
        story: 'Ponto de encaixe da simulação de crédito: `renderMarginAction({ vinculo, margin, view, restriction })` devolve a ação de cada produto. Aqui só um botão ilustrativo.',
      },
    },
  },
};

import { useState } from 'react';

import { Button } from '@/components/ui/button.jsx';

import OutcomeDialog from './OutcomeDialog.jsx';
import { LOSS_REASONS } from './lossReasons.js';

const meta = {
  title: 'Features/Chat/Conversation Header/OutcomeDialog',
  component: OutcomeDialog,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Registrar resultado da conversa. "Ganho" coleta os dados do negócio (parcela e valor liberado saem em centavos inteiros, prazo em meses, produto pelo código de margem); "Perdido" pede o motivo e envia o código (`sem_margem`, `numero_errado`, `falecido`…). O painel abaixo do botão mostra o que o diálogo entrega.',
      },
    },
  },
};

export default meta;

const Playground = ({ initialMode }) => {
  const [mode, setMode] = useState(initialMode);
  const [result, setResult] = useState(null);
  return (
    <div className="space-y-3">
      <Button type="button" variant="outline" onClick={() => setMode(initialMode)}>
        Registrar resultado
      </Button>
      {result ? (
        <pre className="max-w-md overflow-x-auto rounded-md border border-border bg-surface-sunken p-3 text-xs text-foreground">
          {JSON.stringify(result, null, 2)}
        </pre>
      ) : null}
      <OutcomeDialog
        open={mode !== null}
        mode={mode ?? initialMode}
        onModeChange={setMode}
        lossOptions={LOSS_REASONS}
        onConfirmSuccess={(payload) => {
          setResult({ outcome: 'won', ...payload });
          setMode(null);
        }}
        onConfirmLoss={(payload) => {
          setResult({ outcome: 'lost', ...payload });
          setMode(null);
        }}
      />
    </div>
  );
};

export const Ganho = { render: () => <Playground initialMode="success" /> };

export const Perdido = {
  render: () => <Playground initialMode="loss" />,
  parameters: { docs: { description: { story: 'Motivos de perda, com número errado, sem margem consignável e falecido.' } } },
};

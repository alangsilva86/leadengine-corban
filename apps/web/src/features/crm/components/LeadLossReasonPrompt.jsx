import LossReasonDialog from '@/features/chat/components/ConversationArea/LossReasonDialog.jsx';
import { LOSS_REASONS } from '@/features/chat/components/ConversationArea/lossReasons.js';

/**
 * Motivo de perda ao mover um lead para "Perdido" pelo CRM (Kanban, menu do cartão, painel do lead).
 * É o mesmo diálogo e a mesma lista de códigos da conversa (`@ticketz/contracts`, loss-reasons.ts).
 *
 * `prompt` vem de `useMoveLeadStage().lossReasonPrompt`: a mudança de etapa só acontece depois da confirmação;
 * fechar ou cancelar deixa o lead onde estava.
 */
const LeadLossReasonPrompt = ({ prompt }) => (
  <LossReasonDialog
    open={Boolean(prompt?.open)}
    options={LOSS_REASONS}
    onOpenChange={(open) => {
      if (!open) prompt?.onCancel?.();
    }}
    onConfirm={({ reason, notes }) => prompt?.onConfirm?.({ lossReason: reason, notes })}
  />
);

export default LeadLossReasonPrompt;

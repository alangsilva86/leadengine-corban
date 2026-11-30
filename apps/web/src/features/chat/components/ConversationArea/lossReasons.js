/**
 * Motivos de perda do lead, na ordem em que o atendente os vê. `value` é o código enviado à API junto com a mudança
 * para "Perdido" e com o fechamento da conversa. Códigos e rótulos são os de `@ticketz/contracts`
 * (packages/contracts/src/loss-reasons.ts); o teste `lossReasons.test.js` acusa qualquer diferença.
 */
export const LOSS_REASONS = [
  { value: 'sem_interesse', label: 'Sem interesse' },
  { value: 'sem_margem', label: 'Sem margem disponível' },
  { value: 'orcamento', label: 'Sem orçamento disponível' },
  { value: 'concorrencia', label: 'Fechou com a concorrência' },
  { value: 'documentacao', label: 'Documentação incompleta' },
  { value: 'numero_errado', label: 'Número errado' },
  { value: 'falecido', label: 'Falecido' },
  { value: 'outro', label: 'Outro' },
];

export const LOSS_REASON_HELPERS = LOSS_REASONS.reduce((acc, item) => {
  acc[item.value] = item.label;
  return acc;
}, {});

export const isLossReasonCode = (value) => typeof value === 'string' && Object.hasOwn(LOSS_REASON_HELPERS, value);

export default LOSS_REASONS;

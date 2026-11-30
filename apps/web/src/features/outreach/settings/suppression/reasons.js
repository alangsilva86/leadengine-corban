/** Motivos da lista de não contato (enum `suppression_entries.reason`). */
export const SUPPRESSION_REASON_OPTIONS = Object.freeze({
  OPT_OUT: 'Pedido do próprio contato',
  NAO_ME_PERTURBE: 'Não Me Perturbe',
  STATE_LIST: 'Lista estadual de bloqueio',
  MANUAL: 'Lista da empresa',
  INVALID_NUMBER: 'Número inválido',
  COMPLAINT: 'Reclamação',
  // Só entra por integração (Margens), junto com o bloqueio do contato; a API não deixa incluir nem remover à mão.
  DECEASED: 'Óbito informado',
});

/** Adicionar um número por vez. */
export const SINGLE_REASONS = Object.freeze(['MANUAL', 'OPT_OUT', 'NAO_ME_PERTURBE', 'STATE_LIST', 'COMPLAINT', 'INVALID_NUMBER']);

/** Importação de arquivo. */
export const IMPORT_REASONS = Object.freeze(['NAO_ME_PERTURBE', 'STATE_LIST', 'MANUAL']);

/** Só entradas manuais podem ser removidas pela tela (as demais são prova de pedido/lista oficial). */
export const REMOVABLE_REASONS = Object.freeze(['MANUAL', 'INVALID_NUMBER']);

/** Entradas que nunca saem da lista: a tela diz isso no lugar do botão de remover. */
const PERMANENT_REASON_NOTES = Object.freeze({
  DECEASED: 'Bloqueio por óbito: não pode ser removido.',
});

export const permanentReasonNote = (reason) => PERMANENT_REASON_NOTES[String(reason ?? '').toUpperCase()] ?? null;

export const reasonLabel = (reason) => SUPPRESSION_REASON_OPTIONS[String(reason ?? '').toUpperCase()] ?? 'Outro motivo';

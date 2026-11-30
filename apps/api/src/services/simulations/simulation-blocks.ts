const BLOCKS = {
  PRODUCT_NOT_SUPPORTED: [422, 'Nesta versão só o empréstimo consignado é simulado. Cartão consignado e cartão benefício dependem do limite e das regras de saque de cada banco.'],
  CONTACT_DECEASED: [409, 'Óbito informado para este contato: não é possível simular.'],
  VINCULO_SUPPRESSED: [409, 'Este vínculo está marcado como não contatar pela origem: não é possível simular.'],
  MARGIN_UNAVAILABLE: [422, 'Não há margem com valor positivo para este produto neste vínculo.'],
  INSTALLMENT_ABOVE_MARGIN: [422, 'A parcela passa da margem livre lida para este produto.'],
  INSTALLMENT_ABOVE_BLOCKED_MARGIN: [422, 'A parcela passa do valor de margem bloqueada lido para este produto.'],
  RATE_REQUIRED: [400, 'Escolha uma tabela de taxa ou informe a taxa mensal.'],
  RATE_TABLE_NOT_FOUND: [404, 'Tabela de taxa não encontrada.'],
  RATE_TABLE_INACTIVE: [422, 'Esta tabela de taxa está desativada.'],
  RATE_TABLE_CHANGED: [409, 'A taxa desta tabela mudou. Confira o resultado com a taxa atual e salve de novo.'],
  TERM_OUTSIDE_RATE_TABLE: [422, 'O prazo está fora do intervalo aceito por esta tabela de taxa.'],
  NO_BENEFIT_VINCULO: [422, 'Este vínculo não tem um convênio de saque benefício habilitado na Fatorcard.'],
  NO_ACTIVE_TABLE: [422, 'Não há tabela vigente de saque benefício para este convênio na data da simulação.'],
  BELOW_MINIMUM: [422, 'O valor líquido calculado ficou abaixo do mínimo publicado para a operação.'],
  FATORCARD_SELECTION_REQUIRED: [400, 'Selecione uma condição vigente da Fatorcard para simular o cartão benefício.'],
  FATORCARD_CATALOG_UNAVAILABLE: [503, 'Não foi possível consultar o catálogo publicado da Fatorcard. Tente novamente.'],
  FATORCARD_CATALOG_CHANGED: [409, 'A publicação diária da Fatorcard mudou. Consulte as condições novamente.'],
  FATORCARD_OPTION_INVALID: [422, 'A condição selecionada não está vigente para este convênio e prazo.'],
  MARGIN_CHANGED: [409, 'A disponibilidade da margem mudou. Consulte a margem atual antes de simular.'],
} as const;

export type CreditSimulationBlockCode = keyof typeof BLOCKS;

/** A rota responde com o código, a mensagem e os detalhes sem expor a causa interna. */
export class CreditSimulationBlockedError extends Error {
  public readonly status: number;

  constructor(
    public readonly code: CreditSimulationBlockCode,
    public readonly details: Record<string, unknown> = {},
  ) {
    const [status, message] = BLOCKS[code];
    super(message);
    this.name = 'CreditSimulationBlockedError';
    this.status = status;
  }
}

export const isCreditSimulationBlockedError = (error: unknown): error is CreditSimulationBlockedError =>
  error instanceof CreditSimulationBlockedError;

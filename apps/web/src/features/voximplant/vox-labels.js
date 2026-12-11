/** Rótulos dos completion codes da Vox. */
export const RESULT_LABELS = {
  Call_Answered: 'Atendida', No_Answer: 'Sem resposta', AMD: 'Caixa postal', Abandoned: 'Abandonada',
  Call_Busy: 'Ocupado', Invalid_Number: 'Número inválido', Temporary_Unavailable: 'Destino indisponível',
  Call_Was_Rejected: 'Recusada', Restricted_By_DNC: 'Destino bloqueado', Request_Terminated: 'Encerrada',
  Insufficient_Funds: 'Saldo insuficiente', No_Agents: 'Sem agentes', Lost_By_Agent: 'Perdida pelo agente',
  Call_Prohibited: 'Chamada bloqueada', Other_Error: 'Falha de discagem', System_Error: 'Falha do sistema',
};

/** Etapa em que a ligação parou (mesma lista e ordem de `STAGES` na API). */
export const STAGE_LABELS = {
  not_answered: 'Não atendeu',
  voicemail: 'Caixa postal',
  hung_up: 'Desligou antes de responder',
  no_response: 'Atendeu, resposta não entendida',
  refused: 'Recusou',
  accepted: 'Aceitou',
  answered: 'Atendida, sem anotação conhecida',
};

/** Permissões da Meta em linguagem simples (nunca mostramos o nome técnico fora de "Detalhes técnicos"). */
export const SCOPE_LABELS: Record<string, string> = {
  pages_show_list: 'Ver a lista das suas Páginas',
  pages_manage_metadata: 'Receber avisos de novas mensagens e leads',
  pages_read_engagement: 'Ler informações básicas da Página',
  pages_messaging: 'Ler e responder mensagens do Messenger',
  instagram_basic: 'Ver o perfil do Instagram vinculado',
  instagram_manage_messages: 'Ler e responder mensagens do Instagram Direct',
  business_management: 'Ver o portfólio de negócios das Páginas',
  leads_retrieval: 'Ler os leads dos formulários de anúncio',
  pages_manage_ads: 'Acessar os formulários de anúncio da Página',
  ads_read: 'Ver os anúncios que geraram cada lead',
};

export const describeScope = (scope: string) => SCOPE_LABELS[scope] ?? 'Uma permissão adicional da Meta';

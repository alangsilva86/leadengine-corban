import { useCallback, useEffect, useState } from 'react';

import { getFriendlyErrorMessage } from '@/lib/errors.js';

import { useContactVinculos } from '../hooks/useContactVinculos.js';
import { useMarginRefreshRequest } from '../hooks/useMarginRefreshRequest.js';
import MarginCard from './MarginCard.jsx';

/**
 * Cartão de margem ligado à API: busca os vínculos do contato e envia o pedido de nova leitura.
 * Usado no painel do contato (conversa), no painel do lead (CRM) e no detalhe do contato.
 *
 * `wrap(card)` deixa cada tela decidir a moldura (borda, espaçamento) sem deixar moldura vazia quando o contato
 * não tem vínculo: ele só é chamado quando há algo para mostrar.
 *
 * @param {{
 *   contactId?: string | null,
 *   enabled?: boolean,
 *   framed?: boolean,
 *   renderMarginAction?: (args: { vinculo: any, margin: any, view: any, restriction: any }) => import('react').ReactNode,
 *   wrap?: (card: import('react').ReactNode) => import('react').ReactNode,
 *   className?: string,
 * }} props
 */
const ContactMargins =({ contactId, enabled = true, framed = false, renderMarginAction = undefined, wrap = undefined, className = undefined }) => {
  const query = useContactVinculos(contactId, { enabled });
  const refresh = useMarginRefreshRequest(contactId);
  const [feedback, setFeedback] = useState({});

  useEffect(() => {
    setFeedback({});
  }, [contactId]);

  const { mutateAsync } = refresh;
  const handleRequestRefresh = useCallback(
    async (vinculo) => {
      if (!vinculo?.id) return;
      setFeedback((current) => ({ ...current, [vinculo.id]: { status: 'submitting' } }));
      try {
        await mutateAsync({ vinculoId: vinculo.id });
        // O pedido feito aparece a partir de `refreshRequestedAt`, já gravado no cache pelo hook.
        setFeedback((current) => ({ ...current, [vinculo.id]: { status: 'requested' } }));
      } catch (error) {
        setFeedback((current) => ({
          ...current,
          [vinculo.id]:
            error?.status === 409
              ? { status: 'conflict' }
              : { status: 'error', message: getFriendlyErrorMessage(error, 'Tente de novo em instantes.') },
        }));
      }
    },
    [mutateAsync],
  );

  const items = query.data?.items ?? [];
  const failed = query.isError && items.length === 0;
  const hidden = failed ? query.error?.status === 404 || query.error?.status === 403 : items.length === 0;
  if (!contactId || hidden) return null;

  const card = (
    <MarginCard
      data={query.data ?? null}
      status={failed ? 'error' : 'ready'}
      error={failed ? query.error : null}
      onRetry={() => void query.refetch()}
      onRequestRefresh={handleRequestRefresh}
      refreshFeedback={feedback}
      renderMarginAction={renderMarginAction}
      framed={framed}
      className={className}
    />
  );

  return typeof wrap === 'function' ? wrap(card) : card;
};

export default ContactMargins;

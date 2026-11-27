import { useEffect, useState } from 'react';

import { extractApiErrorInfo } from '@/lib/outreach-errors.js';

import { fetchFirstMessagePreview } from '../api.js';
import { useDebouncedValue } from './useDebouncedValue.js';

const IDLE = { status: 'idle', text: null, companyName: null, compliance: null, errorCode: null, contactId: null };

/**
 * Prévia da primeira mensagem (modelo da empresa renderizado pela API para um contato já cadastrado).
 * Recarrega quando o motivo muda, com atraso para não chamar a API a cada tecla.
 */
export const useFirstMessagePreview = ({ enabled = true, contactId = null, instanceId = null, motivo = '' } = {}) => {
  const debouncedMotivo = useDebouncedValue(motivo ?? '', 500);
  const [state, setState] = useState(IDLE);

  useEffect(() => {
    // A prévia da API exige um contato cadastrado; sem ele, o diálogo monta a mensagem localmente.
    if (!enabled || !contactId) {
      setState(IDLE);
      return undefined;
    }
    let active = true;
    // Mesmo contato (só o motivo mudou): mantém o texto enquanto recarrega. Outro contato: nunca mostra
    // a prévia do anterior (nome e origem seriam de outra pessoa).
    setState((current) =>
      current.contactId === contactId ? { ...current, status: 'loading' } : { ...IDLE, status: 'loading', contactId },
    );
    fetchFirstMessagePreview({ contactId, instanceId, motivo: debouncedMotivo })
      .then((preview) => {
        if (!active) return;
        setState({
          status: preview.text ? 'ready' : 'error',
          text: preview.text,
          companyName: preview.companyName,
          compliance: preview.compliance,
          errorCode: null,
          contactId,
        });
      })
      .catch((error) => {
        if (!active) return;
        setState({ ...IDLE, status: 'error', errorCode: extractApiErrorInfo(error).code, contactId });
      });
    return () => {
      active = false;
    };
  }, [enabled, contactId, instanceId, debouncedMotivo]);

  return state;
};

export default useFirstMessagePreview;

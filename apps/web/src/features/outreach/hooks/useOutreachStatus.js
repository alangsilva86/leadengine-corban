import { useEffect, useState } from 'react';

import { extractApiErrorInfo } from '@/lib/outreach-errors.js';

import { fetchOutreachSettings } from '../api.js';

const pickString = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

const pickCompanyName = (settings) => {
  const value = settings?.identity?.companyName ?? settings?.companyName ?? null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

/**
 * Se a empresa ativou o início de conversas (`outreach.enabled`).
 * Quem não pode ler as configurações (ex.: 403 para atendentes) recebe `unknown`: o formulário segue
 * liberado e a própria API responde `OUTREACH_DISABLED` se for o caso.
 */
export const useOutreachStatus = ({ enabled = true } = {}) => {
  const [state, setState] = useState({ status: enabled ? 'loading' : 'idle', companyName: null, template: null, identity: null });

  useEffect(() => {
    if (!enabled) {
      setState({ status: 'idle', companyName: null, template: null, identity: null });
      return undefined;
    }
    let active = true;
    setState((current) => ({ ...current, status: 'loading' }));
    fetchOutreachSettings()
      .then((settings) => {
        if (!active) return;
        const isEnabled = settings?.enabled === true;
        setState({
          status: isEnabled ? 'enabled' : 'disabled',
          companyName: pickCompanyName(settings),
          // Modelo e identificação: permitem montar a primeira mensagem de um contato ainda não cadastrado.
          template: pickString(settings?.firstMessageTemplate),
          identity: settings?.identity && typeof settings.identity === 'object' ? settings.identity : null,
        });
      })
      .catch((error) => {
        if (!active) return;
        const { code } = extractApiErrorInfo(error);
        setState({ status: code === 'OUTREACH_DISABLED' ? 'disabled' : 'unknown', companyName: null, template: null, identity: null });
      });
    return () => {
      active = false;
    };
  }, [enabled]);

  return state;
};

export default useOutreachStatus;

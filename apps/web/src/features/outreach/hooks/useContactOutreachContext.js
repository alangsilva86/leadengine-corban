import { useEffect, useMemo, useState } from 'react';
import { extractPhoneDigits, normalizePhoneE164, PHONE_MAX_DIGITS, PHONE_MIN_DIGITS } from '@ticketz/shared';

import { findContactByPhone } from '@/features/chat/hooks/useManualConversationLauncher.js';

import { checkSuppression, fetchContactConsentState } from '../api.js';
import { findActiveConsent, findActiveLegitimateInterest } from '../lib/consent.js';
import { useDebouncedValue } from './useDebouncedValue.js';

const EMPTY = {
  status: 'idle',
  phoneE164: null,
  contact: null,
  existingConsent: null,
  // Lead do Margens com registro de legítimo interesse para este telefone, com a configuração da empresa ligada.
  legitimateInterest: null,
  suppressionEntries: [],
};

const toE164 = (value) => normalizePhoneE164(value ?? '', { minDigits: PHONE_MIN_DIGITS, maxDigits: PHONE_MAX_DIGITS });

const isActiveEntry = (entry, now) => {
  if (!entry) return false;
  if (!entry.expiresAt) return true;
  const expires = new Date(entry.expiresAt).getTime();
  return !Number.isFinite(expires) || expires > now;
};

/** Pedido de saída (OPT_OUT) e bloqueios de lista (Não Me Perturbe, estadual, manual…) vigentes. */
export const splitSuppressionEntries = (entries, now = Date.now()) => {
  const active = (Array.isArray(entries) ? entries : []).filter((entry) => isActiveEntry(entry, now));
  const reasonOf = (entry) => String(entry.reason ?? '').toUpperCase();
  return {
    optOut: active.find((entry) => reasonOf(entry) === 'OPT_OUT') ?? null,
    // Óbito (DECEASED) é definitivo: quando existe, é ele que explica o bloqueio.
    blocking:
      active.find((entry) => reasonOf(entry) === 'DECEASED') ?? active.find((entry) => reasonOf(entry) !== 'OPT_OUT') ?? null,
  };
};

/**
 * O que já sabemos do telefone digitado: contato cadastrado, autorização vigente e listas de não contato.
 * Tudo é opcional: se uma consulta falhar (ex.: sem permissão), seguimos sem ela e a API confere no envio.
 */
export const useContactOutreachContext = ({ enabled = true, phone = '' } = {}) => {
  const debouncedPhone = useDebouncedValue(phone ?? '', 500);
  const [state, setState] = useState(EMPTY);

  useEffect(() => {
    if (!enabled) {
      setState(EMPTY);
      return undefined;
    }
    const phoneE164 = toE164(debouncedPhone);
    const digits = phoneE164 ? extractPhoneDigits(phoneE164) : null;
    if (!phoneE164 || !digits) {
      setState(EMPTY);
      return undefined;
    }

    let active = true;
    setState({ ...EMPTY, status: 'loading', phoneE164 });

    const contactPromise = findContactByPhone(digits)
      .then(async (contact) => {
        if (!contact?.id) return { contact: null, existingConsent: null, legitimateInterest: null };
        const consentState = await fetchContactConsentState(contact.id).catch(() => null);
        // A listagem de contatos não traz os campos do INSS; a rota de consentimentos traz.
        const withInss =
          typeof consentState?.isInssBeneficiary === 'boolean'
            ? { ...contact, isInssBeneficiary: consentState.isInssBeneficiary, inssBenefitGrantedAt: consentState.inssBenefitGrantedAt }
            : contact;
        return {
          contact: withInss,
          existingConsent: findActiveConsent(consentState?.items ?? []),
          legitimateInterest: findActiveLegitimateInterest(consentState?.items ?? [], {
            enabled: consentState?.legitimateInterestEnabled === true,
          }),
        };
      })
      .catch(() => ({ contact: null, existingConsent: null, legitimateInterest: null }));
    const suppressionPromise = checkSuppression(phoneE164)
      .then((result) => result.entries)
      .catch(() => []);

    Promise.all([contactPromise, suppressionPromise]).then(([contactInfo, suppressionEntries]) => {
      if (!active) return;
      setState({ status: 'ready', phoneE164, ...contactInfo, suppressionEntries });
    });

    return () => {
      active = false;
    };
  }, [enabled, debouncedPhone]);

  // Enquanto o atendente digita (antes do atraso terminar), o resultado ainda é do telefone anterior:
  // nunca devolvemos a autorização ou a lista de bloqueio de outro número.
  const currentE164 = useMemo(() => (enabled ? toE164(phone) : null), [enabled, phone]);
  if (state.phoneE164 !== currentE164) {
    return currentE164 ? { ...EMPTY, status: 'loading', phoneE164: currentE164 } : EMPTY;
  }
  return state;
};

export default useContactOutreachContext;

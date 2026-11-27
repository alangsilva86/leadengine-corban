import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api.js';
import { createContactConsent, updateContactInss } from '@/features/outreach/api.js';
import { toDateInputValue } from '@/features/outreach/lib/consent.js';
import { extractPhoneDigits, normalizePhoneE164, PHONE_MAX_DIGITS, PHONE_MIN_DIGITS } from '@ticketz/shared';

export const MANUAL_PAYLOAD_LIMITS = {
  minPhoneDigits: PHONE_MIN_DIGITS,
  maxPhoneDigits: PHONE_MAX_DIGITS,
};

export const MANUAL_PAYLOAD_ERRORS = {
  phone: 'Informe um telefone válido com DDD e país.',
  message: 'Digite a mensagem inicial.',
  instance: 'Selecione uma instância conectada.',
};

export const validateManualPayload = ({ phone, message, instanceId }) => {
  const normalizedPhone = normalizePhoneE164(phone, {
    minDigits: MANUAL_PAYLOAD_LIMITS.minPhoneDigits,
    maxDigits: MANUAL_PAYLOAD_LIMITS.maxPhoneDigits,
  });

  const digits = normalizedPhone ? extractPhoneDigits(normalizedPhone) : null;
  const trimmedMessage = typeof message === 'string' ? message.trim() : '';
  const normalizedInstanceId = typeof instanceId === 'string' ? instanceId.trim() : '';

  const errors = {};

  if (!digits || !normalizedPhone) {
    errors.phone = MANUAL_PAYLOAD_ERRORS.phone;
  }

  if (!trimmedMessage) {
    errors.message = MANUAL_PAYLOAD_ERRORS.message;
  }

  if (!normalizedInstanceId) {
    errors.instanceId = MANUAL_PAYLOAD_ERRORS.instance;
  }

  const hasErrors = Object.keys(errors).length > 0;

  return {
    errors: hasErrors ? errors : null,
    payload: hasErrors
      ? null
      : {
          phone: normalizedPhone,
          digits,
          message: trimmedMessage,
          instanceId: normalizedInstanceId,
        },
  };
};
const CONTACT_LOOKUP_LIMIT = 5;

const normalizePhonePayload = (value) => {
  const phoneE164 = normalizePhoneE164(value, {
    minDigits: MANUAL_PAYLOAD_LIMITS.minPhoneDigits,
    maxDigits: MANUAL_PAYLOAD_LIMITS.maxPhoneDigits,
  });
  if (!phoneE164) {
    return null;
  }

  const digits = extractPhoneDigits(phoneE164);
  if (!digits) {
    return null;
  }

  return { digits, phoneE164 };
};

const generateIdempotencyKey = () => {
  const rand = Math.random().toString(36).slice(2, 10);
  return `manual-${Date.now().toString(36)}-${rand}`;
};

const extractContactsFromResponse = (payload) => {
  if (Array.isArray(payload?.data?.items)) {
    return payload.data.items;
  }
  if (Array.isArray(payload?.items)) {
    return payload.items;
  }
  if (Array.isArray(payload?.data)) {
    return payload.data;
  }
  if (Array.isArray(payload)) {
    return payload;
  }
  return [];
};

const matchesPhoneDigits = (contact, digits) => {
  if (!contact) {
    return false;
  }
  const phone = extractPhoneDigits(contact.phone ?? contact.primaryPhone ?? null);
  if (phone) {
    return phone === digits;
  }
  const metadataPhone = extractPhoneDigits(contact.metadata?.phone ?? null);
  return metadataPhone === digits;
};

export const findContactByPhone = async (digits) => {
  if (!digits) {
    return null;
  }

  const searchTerms = [digits, `+${digits}`];
  for (const term of searchTerms) {
    const params = new URLSearchParams({ limit: String(CONTACT_LOOKUP_LIMIT), search: term });
    const response = await apiGet(`/api/contacts?${params.toString()}`);
    const items = extractContactsFromResponse(response);
    const match = items.find((item) => matchesPhoneDigits(item, digits));
    if (match) {
      return match;
    }
  }

  return null;
};

const ensureContactForPhone = async ({ digits, phoneE164 }) => {
  const fallbackE164 =
    phoneE164 ??
    normalizePhoneE164(digits, {
      minDigits: MANUAL_PAYLOAD_LIMITS.minPhoneDigits,
      maxDigits: MANUAL_PAYLOAD_LIMITS.maxPhoneDigits,
    });
  if (!fallbackE164) {
    throw new Error('Informe um telefone válido com DDD e país.');
  }
  const existing = await findContactByPhone(digits);
  if (existing?.id) {
    const contactPhone = typeof existing.phone === 'string' && existing.phone.trim().length > 0 ? existing.phone : fallbackE164;
    const normalizedPhone = contactPhone.startsWith('+') ? contactPhone : fallbackE164;
    return { contact: existing, phoneE164: normalizedPhone };
  }

  try {
    const response = await apiPost('/api/contacts', {
      name: fallbackE164,
      phone: fallbackE164,
    });
    const contact = response?.data ?? response ?? null;
    if (contact?.id) {
      return { contact, phoneE164: fallbackE164 };
    }
  } catch (error) {
    if (error?.status === 409) {
      const retry = await findContactByPhone(digits);
      if (retry?.id) {
        const normalizedPhone =
          typeof retry.phone === 'string' && retry.phone.trim().length > 0 ? retry.phone : fallbackE164;
        return { contact: retry, phoneE164: normalizedPhone.startsWith('+') ? normalizedPhone : fallbackE164 };
      }
    }
    throw error;
  }

  throw new Error('Não foi possível preparar o contato para envio manual.');
};

export const useManualConversationLauncher = () => {
  const queryClient = useQueryClient();
  // Autorizações já gravadas nesta sessão (por contato): se o envio for recusado (ex.: fora do horário)
  // e o atendente tentar de novo, não duplicamos o registro de consentimento.
  const recordedConsentsRef = useRef(new Map());

  const mutation = useMutation({
    mutationKey: ['lead-inbox', 'manual-conversation'],
    mutationFn: async ({ phone, message, instanceId, consent = null, inss = null }) => {
      const validation = validateManualPayload({ phone, message, instanceId });

      if (!validation.payload) {
        const fallbackMessage =
          validation.errors?.phone ?? validation.errors?.message ?? validation.errors?.instanceId ?? 'Dados inválidos.';
        const error = new Error(fallbackMessage);
        error.details = validation.errors;
        throw error;
      }

      const { digits, phone: validatedPhone, message: validatedMessage, instanceId: validatedInstance } = validation.payload;
      const normalizedPhone = normalizePhonePayload(validatedPhone);
      const phoneE164 = normalizedPhone?.phoneE164 ?? validatedPhone;
      const digitsToUse = normalizedPhone?.digits ?? digits;
      const trimmedMessage = validatedMessage;
      const normalizedInstance = validatedInstance;

      const { contact, phoneE164: resolvedPhone } = await ensureContactForPhone({ digits: digitsToUse, phoneE164 });
      if (!contact?.id) {
        throw new Error('Não foi possível localizar o contato para o envio manual.');
      }

      // Primeiro contato: registra a autorização (LGPD) e os dados do INSS antes de enviar.
      if (consent) {
        // A data de hoje vira "agora" no corpo (muda a cada tentativa): compara pelo dia, não pelo horário.
        const fingerprint = JSON.stringify({
          ...consent,
          collectedAt: consent.collectedAt ? toDateInputValue(new Date(consent.collectedAt)) : null,
        });
        if (recordedConsentsRef.current.get(contact.id) !== fingerprint) {
          await createContactConsent(contact.id, consent);
          recordedConsentsRef.current.set(contact.id, fingerprint);
        }
      }
      if (inss) {
        await updateContactInss(contact.id, inss);
      }

      const idempotencyKey = generateIdempotencyKey();
      const outboundResponse = await apiPost(
        `/api/contacts/${contact.id}/messages`,
        {
          payload: {
            type: 'text',
            text: trimmedMessage,
          },
          idempotencyKey,
          to: resolvedPhone,
          instanceId: normalizedInstance,
        },
        {
          headers: {
            'Idempotency-Key': idempotencyKey,
          },
        }
      );

      const normalizedResponse = outboundResponse ?? null;

      return {
        contact,
        contactId: contact.id ?? null,
        ticket: null,
        ticketId: normalizedResponse?.ticketId ?? null,
        message: null,
        messageId: normalizedResponse?.messageId ?? null,
        outboundResponse: normalizedResponse,
        raw: normalizedResponse,
      };
    },
    onSuccess: (result) => {
      if (result?.ticketId) {
        queryClient.invalidateQueries({
          queryKey: ['chat', 'messages', result.ticketId],
        });
      }
      queryClient.invalidateQueries({ queryKey: ['chat', 'tickets'] });
    },
  });

  return {
    launch: (payload) => mutation.mutateAsync(payload),
    isPending: mutation.isPending,
    error: mutation.error,
    data: mutation.data,
    reset: mutation.reset,
    isAvailable: true,
    unavailableReason: null,
  };
};

export default useManualConversationLauncher;

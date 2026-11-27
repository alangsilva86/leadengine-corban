import { useCallback, useEffect, useMemo, useState } from 'react';

import { checkFirstMessage, fillPendingPlaceholders, renderFirstMessageTemplate } from '../lib/firstMessageCompliance.js';
import { useFirstMessagePreview } from './useFirstMessagePreview.js';

/**
 * Mantém a "Mensagem inicial" sincronizada com o modelo da empresa até o atendente editar o texto.
 * Depois da edição, o modelo só volta com "Voltar ao modelo". Também calcula a conferência ao vivo.
 *
 * Contato já cadastrado: usa a prévia da API (GET /api/outreach/first-message-preview, exige contactId).
 * Contato novo: monta localmente a partir do modelo e da identificação das configurações.
 *
 * `form` é o react-hook-form do diálogo (campos `message` e `motivo`).
 */
export const useFirstMessageDraft = ({
  form,
  enabled,
  contactId,
  instanceId,
  motivo,
  origem,
  message,
  companyName,
  fallbackTemplate = null,
  identity = null,
  agentName = null,
}) => {
  const preview = useFirstMessagePreview({ enabled, contactId, instanceId, motivo });
  const [edited, setEdited] = useState(false);

  const localText = useMemo(() => {
    if (!fallbackTemplate) return null;
    return renderFirstMessageTemplate(fallbackTemplate, {
      agente: agentName,
      empresa: identity?.companyName,
      cnpj: identity?.cnpj,
      banco: identity?.partnerBank,
    });
  }, [agentName, fallbackTemplate, identity]);

  // Contato cadastrado: prévia da API (tem o nome e a origem já registrada); se falhar, o modelo local.
  const baseText = contactId ? (preview.text ?? (preview.status === 'error' ? localText : null)) : localText;
  const templateText = useMemo(
    () => (baseText ? fillPendingPlaceholders(baseText, { motivo, origem }) : null),
    [baseText, motivo, origem],
  );

  useEffect(() => {
    if (!enabled || edited || !templateText) return;
    if (form.getValues('message') !== templateText) {
      form.setValue('message', templateText, { shouldDirty: true });
    }
  }, [edited, enabled, form, templateText]);

  useEffect(() => {
    if (!enabled) setEdited(false);
  }, [enabled]);

  const restoreTemplate = useCallback(() => {
    setEdited(false);
    if (templateText) form.setValue('message', templateText, { shouldDirty: true });
  }, [form, templateText]);

  const checklist = useMemo(
    () => checkFirstMessage(message, { companyName: companyName ?? preview.companyName }),
    [companyName, message, preview.companyName],
  );

  let templateStatus = contactId ? preview.status : localText ? 'ready' : 'idle';
  if (contactId && preview.status === 'error' && localText) templateStatus = 'ready';

  return {
    checklist,
    templateStatus,
    previewErrorCode: preview.errorCode,
    canRestoreTemplate: Boolean(edited && templateText && templateText !== message),
    restoreTemplate,
    markEdited: () => setEdited(true),
  };
};

export default useFirstMessageDraft;

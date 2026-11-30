import { useEffect, useMemo, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Loader2, Send } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Checkbox } from '@/components/ui/checkbox.jsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog.jsx';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form.jsx';
import { Input } from '@/components/ui/input.jsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select.jsx';
import useWhatsAppInstances from '@/features/whatsapp/hooks/useWhatsAppInstances.jsx';
import ConsentFields from '@/features/outreach/components/ConsentFields.jsx';
import FirstMessageFields from '@/features/outreach/components/FirstMessageFields.jsx';
import InssFields from '@/features/outreach/components/InssFields.jsx';
import OutreachDisabledNotice from '@/features/outreach/components/OutreachDisabledNotice.jsx';
import PolicyNotice from '@/features/outreach/components/PolicyNotice.jsx';
import { useContactOutreachContext, splitSuppressionEntries } from '@/features/outreach/hooks/useContactOutreachContext.js';
import { useFirstMessageDraft } from '@/features/outreach/hooks/useFirstMessageDraft.js';
import { useOutreachStatus } from '@/features/outreach/hooks/useOutreachStatus.js';
import {
  buildConsentPayload,
  buildInssPayload,
  EMPTY_CONSENT,
  EMPTY_INSS,
  formatDateBR,
  inssFromContact,
  parseDateInput,
  validateConsent,
  validateInss,
} from '@/features/outreach/lib/consent.js';
import { describeSuppressionReason, extractApiErrorInfo, resolveOutreachErrorCopy } from '@/lib/outreach-errors.js';
import { validateManualPayload } from '../hooks/useManualConversationLauncher.js';
import useOptionalAuthUser from '../hooks/useOptionalAuthUser.js';

const isConnectedInstance = (instance) => {
  if (!instance || typeof instance.id !== 'string' || instance.id.trim().length === 0) {
    return false;
  }
  if (instance.connected === true) {
    return true;
  }
  return typeof instance.status === 'string' && instance.status.toLowerCase() === 'connected';
};

const instanceLabel = (instance) => {
  if (typeof instance.name === 'string' && instance.name.trim()) return instance.name.trim();
  if (typeof instance.displayId === 'string' && instance.displayId.trim()) return instance.displayId.trim();
  return instance.id.trim();
};

/** Erro do envio: bloqueio de política (com o porquê) ou mensagem simples. */
const resolveSubmitError = (error) => {
  if (!error) return null;
  if (typeof error === 'string') return { title: null, description: error, detail: null, code: null };
  const info = extractApiErrorInfo(error);
  const policy = resolveOutreachErrorCopy(info.code, info.details);
  if (policy) return policy;
  return { title: null, description: info.message ?? 'Não foi possível iniciar a conversa. Tente novamente em instantes.', detail: null, code: info.code };
};

const ManualConversationDialog = ({
  open,
  onOpenChange,
  onSubmit,
  onSuccess,
  isSubmitting = false,
  error,
  defaultPhone = '',
}) => {
  const phoneInputRef = useRef(null);
  // Último valor do INSS preenchido automaticamente a partir do cadastro (para não sobrescrever o que o atendente marcou).
  const autoInssRef = useRef(null);
  const [submitError, setSubmitError] = useState(null);
  const [useExistingConsent, setUseExistingConsent] = useState(true);
  const { instances = [], loadInstances } = useWhatsAppInstances();
  const authUser = useOptionalAuthUser();
  const isAdmin = authUser?.role === 'ADMIN';

  const availableInstances = useMemo(
    () => (Array.isArray(instances) ? instances.filter(isConnectedInstance) : []),
    [instances],
  );
  const defaultValues = useMemo(
    () => ({
      phone: defaultPhone ?? '',
      instanceId: '',
      motivo: '',
      message: '',
      consent: { ...EMPTY_CONSENT },
      inss: { ...EMPTY_INSS },
      optOutAck: false,
    }),
    [defaultPhone],
  );
  const form = useForm({ defaultValues });
  const isProcessing = form.formState.isSubmitting || isSubmitting;

  const outreach = useOutreachStatus({ enabled: open });
  const submitErrorInfo = useMemo(() => resolveSubmitError(submitError ?? error), [error, submitError]);
  const [phone, instanceId, motivo, message, consentValues, inssValues, optOutAck] = form.watch([
    'phone',
    'instanceId',
    'motivo',
    'message',
    'consent',
    'inss',
    'optOutAck',
  ]);

  const contactContext = useContactOutreachContext({ enabled: open && outreach.status !== 'disabled', phone });
  // Base legal já registrada: o consentimento vale antes; sem ele, o legítimo interesse do lead do Margens (só quando a
  // empresa ligou essa opção — a API confere de novo no envio).
  const existingConsent = contactContext.existingConsent ?? contactContext.legitimateInterest ?? null;
  const reusingLegitimateInterest = existingConsent?.legalBasis === 'LEGITIMATE_INTEREST';
  const suppression = useMemo(() => splitSuppressionEntries(contactContext.suppressionEntries), [contactContext.suppressionEntries]);
  // Depois de um pedido de saída, só uma autorização nova (e explícita) libera o contato.
  const reusingConsent = Boolean(existingConsent && useExistingConsent && !suppression.optOut);
  const effectiveSourceType = reusingConsent ? existingConsent?.sourceType : consentValues?.sourceType;

  const draft = useFirstMessageDraft({
    form,
    enabled: open && outreach.status !== 'disabled',
    contactId: contactContext.contact?.id ?? null,
    instanceId,
    motivo,
    // O registro de legítimo interesse descreve a proveniência para a auditoria, não é texto para o cliente.
    origem: reusingConsent ? (reusingLegitimateInterest ? null : existingConsent?.source) : consentValues?.source,
    message,
    companyName: outreach.companyName,
    fallbackTemplate: outreach.template,
    identity: outreach.identity,
    // Mesmo valor que a API usa em {{agente}} (nome do usuário logado).
    agentName: typeof authUser?.name === 'string' ? authUser.name : null,
  });

  const outreachDisabled =
    outreach.status === 'disabled' || submitErrorInfo?.code === 'OUTREACH_DISABLED' || draft.previewErrorCode === 'OUTREACH_DISABLED';
  const inssCheck = validateInss(inssValues, { sourceType: effectiveSourceType });
  const blockedBySuppression = Boolean(suppression.blocking);
  const needsOptOutAck = Boolean(suppression.optOut) && !optOutAck;
  // Enquanto conferimos o telefone (cadastro, autorização, listas), o envio espera: evita usar dados de outro número.
  const checkingContact = contactContext.status === 'loading';
  const canSend =
    !isProcessing &&
    !checkingContact &&
    availableInstances.length > 0 &&
    draft.checklist.passed &&
    inssCheck.blockers.length === 0 &&
    !blockedBySuppression &&
    !needsOptOutAck;

  useEffect(() => {
    if (open) {
      if (typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          phoneInputRef.current?.focus?.();
        });
      } else {
        phoneInputRef.current?.focus?.();
      }
    } else {
      form.reset(defaultValues);
      setSubmitError(null);
      setUseExistingConsent(true);
      autoInssRef.current = null;
    }
  }, [open, form, defaultValues]);

  // Uma carga por abertura. `loadInstances` muda de identidade a cada carga (marca de refresh, instância
  // selecionada…); como dependência, o efeito rodava de novo e repetia GET /instances enquanto o diálogo
  // estava aberto.
  const loadInstancesRef = useRef(loadInstances);
  loadInstancesRef.current = loadInstances;
  useEffect(() => {
    if (open) {
      void loadInstancesRef.current?.({ forceRefresh: true });
    }
  }, [open]);

  // Contato já cadastrado: traz a resposta do INSS que já temos (o atendente pode corrigir). Se o telefone mudar
  // para outro contato, troca o que foi preenchido automaticamente — nunca o que o atendente marcou.
  const contactId = contactContext.contact?.id ?? null;
  const contactStatus = contactContext.status;
  useEffect(() => {
    if (contactStatus === 'loading') return;
    const current = form.getValues('inss');
    const untouched = !current?.isBeneficiary || (autoInssRef.current !== null && JSON.stringify(current) === autoInssRef.current);
    if (untouched) {
      const next = contactId ? inssFromContact(contactContext.contact) : { ...EMPTY_INSS };
      if (JSON.stringify(current) !== JSON.stringify(next)) form.setValue('inss', next);
      autoInssRef.current = next.isBeneficiary ? JSON.stringify(next) : null;
    }
    setUseExistingConsent(true);
  }, [contactId, contactStatus]);

  const handleSubmit = form.handleSubmit(async (values) => {
    form.clearErrors();
    setSubmitError(null);

    const validation = validateManualPayload(values);
    const consentErrors = reusingConsent ? {} : validateConsent(values.consent);
    // Depois de um "SAIR", a API só aceita autorização coletada depois do pedido de saída.
    const optedOutAt = suppression.optOut?.createdAt ? new Date(suppression.optOut.createdAt) : null;
    const collectedDay = parseDateInput(values.consent?.collectedAt);
    if (!reusingConsent && !consentErrors.collectedAt && optedOutAt && Number.isFinite(optedOutAt.getTime()) && collectedDay) {
      const optedOutDay = new Date(optedOutAt.getFullYear(), optedOutAt.getMonth(), optedOutAt.getDate());
      if (collectedDay.getTime() < optedOutDay.getTime()) {
        consentErrors.collectedAt = `A nova autorização precisa ser de ${formatDateBR(optedOutAt)} ou depois (data do pedido de saída).`;
      }
    }
    const inss = validateInss(values.inss, { sourceType: effectiveSourceType });
    const fieldErrors = {
      ...(validation.errors ?? {}),
      ...Object.fromEntries(Object.entries(consentErrors).map(([field, text]) => [`consent.${field}`, text])),
      ...Object.fromEntries(Object.entries(inss.errors).map(([field, text]) => [`inss.${field}`, text])),
    };

    if (Object.keys(fieldErrors).length > 0) {
      Object.entries(fieldErrors).forEach(([field, text]) => {
        form.setError(field, { type: 'manual', message: text });
      });
      setSubmitError('Revise os campos destacados antes de enviar.');
      return;
    }
    if (inss.blockers.length > 0 || !draft.checklist.passed || blockedBySuppression || needsOptOutAck) {
      return;
    }

    const { phone: validPhone, message: validMessage, instanceId: validInstance } = validation.payload;
    const payload = {
      phone: validPhone,
      message: validMessage,
      instanceId: validInstance,
      consent: reusingConsent
        ? null
        : buildConsentPayload(values.consent, {
            acknowledgeOptOutReversal: Boolean(suppression.optOut) && Boolean(values.optOutAck),
          }),
      inss: buildInssPayload(values.inss),
    };

    try {
      const result = await onSubmit?.(payload);
      await onSuccess?.(result, payload);
    } catch (submissionError) {
      setSubmitError(submissionError ?? 'Não foi possível iniciar a conversa. Tente novamente em instantes.');
    }
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto border border-border bg-surface text-foreground shadow-[var(--shadow-lg)] sm:max-w-xl">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="text-lg font-semibold text-foreground">Nova conversa no WhatsApp</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            {outreachDisabled
              ? 'Iniciar conversas não está liberado para a sua empresa.'
              : 'Registre a autorização do contato e revise a primeira mensagem antes de enviar.'}
          </DialogDescription>
        </DialogHeader>

        {outreachDisabled ? (
          <>
            <OutreachDisabledNotice isAdmin={isAdmin} onNavigate={() => onOpenChange?.(false)} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange?.(false)}>
                Fechar
              </Button>
            </DialogFooter>
          </>
        ) : (
          <Form {...form}>
            <form onSubmit={handleSubmit} className="space-y-6" noValidate>
              <fieldset className="space-y-4">
                <legend className="text-sm font-semibold text-foreground">Contato</legend>
                <FormField
                  control={form.control}
                  name="phone"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Telefone</FormLabel>
                      <FormControl>
                        <Input
                          placeholder="(00) 00000-0000"
                          autoComplete="tel"
                          inputMode="tel"
                          disabled={isProcessing}
                          {...field}
                          ref={(node) => {
                            field.ref(node);
                            phoneInputRef.current = node;
                          }}
                        />
                      </FormControl>
                      {checkingContact ? (
                        <p className="text-xs text-muted-foreground" role="status">
                          Conferindo o contato…
                        </p>
                      ) : null}
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="instanceId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Número de WhatsApp</FormLabel>
                      <Select
                        disabled={isProcessing || availableInstances.length === 0}
                        onValueChange={field.onChange}
                        value={field.value}
                      >
                        <FormControl>
                          <SelectTrigger className="h-9 w-full rounded-lg border-border bg-surface text-sm text-foreground">
                            <SelectValue placeholder="Selecione um número conectado" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent className="border-border bg-surface-sunken text-foreground">
                          {availableInstances.map((instance) => (
                            <SelectItem key={instance.id.trim()} value={instance.id.trim()}>
                              {instanceLabel(instance)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {blockedBySuppression ? (
                  <PolicyNotice
                    role="status"
                    title="Número na lista de não contato"
                    description="Este número não pode receber mensagens da empresa."
                    detail={describeSuppressionReason(suppression.blocking?.reason) ? `Motivo: ${describeSuppressionReason(suppression.blocking?.reason)}` : null}
                  />
                ) : null}
                {suppression.optOut && !blockedBySuppression ? (
                  <PolicyNotice
                    role="status"
                    title="Este contato pediu para não receber mensagens"
                    description="Só registre uma nova autorização se ele pediu, por conta própria, para voltar a falar com a empresa."
                  >
                    <FormField
                      control={form.control}
                      name="optOutAck"
                      render={({ field }) => (
                        <FormItem className="mt-2 flex flex-row items-start gap-2">
                          <FormControl>
                            <Checkbox checked={field.value} onCheckedChange={(checked) => field.onChange(checked === true)} disabled={isProcessing} />
                          </FormControl>
                          <FormLabel className="text-xs leading-snug font-normal">
                            Ele pediu para voltar a receber mensagens e registrei a nova autorização abaixo.
                          </FormLabel>
                        </FormItem>
                      )}
                    />
                  </PolicyNotice>
                ) : null}
              </fieldset>

              <ConsentFields
                disabled={isProcessing}
                existingConsent={suppression.optOut ? null : existingConsent}
                useExisting={reusingConsent}
                onUseExistingChange={setUseExistingConsent}
              />

              <InssFields disabled={isProcessing} blockers={inssCheck.blockers} />

              <FirstMessageFields
                disabled={isProcessing}
                checklist={draft.checklist}
                templateStatus={draft.templateStatus}
                canRestoreTemplate={draft.canRestoreTemplate}
                onRestoreTemplate={draft.restoreTemplate}
                onMessageEdited={draft.markEdited}
              />

              {submitErrorInfo ? (
                submitErrorInfo.title ? (
                  <PolicyNotice title={submitErrorInfo.title} description={submitErrorInfo.description} detail={submitErrorInfo.detail} />
                ) : (
                  <p className="text-sm font-medium text-destructive" role="alert">
                    {submitErrorInfo.description}
                  </p>
                )
              ) : null}

              <DialogFooter className="gap-2">
                <Button type="button" variant="outline" disabled={isProcessing} onClick={() => onOpenChange?.(false)}>
                  Cancelar
                </Button>
                <Button type="submit" disabled={!canSend}>
                  {isProcessing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Send aria-hidden="true" />}
                  Enviar
                </Button>
              </DialogFooter>
            </form>
          </Form>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default ManualConversationDialog;

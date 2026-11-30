import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';

import { ErrorState } from '@/components/page';
import { Button } from '@/components/ui/button.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { extractApiErrorInfo, resolveOutreachErrorCopy } from '@/lib/outreach-errors.js';

import { fetchOutreachSettings, saveOutreachSettings } from '../api.js';
import { isValidCnpj } from '../lib/cnpj.js';
import { formToSettings, settingsToForm, validateSettingsForm } from '../lib/settingsForm.js';
import ContactHoursCard from './ContactHoursCard.jsx';
import IdentityCard from './IdentityCard.jsx';
import LegalBasisCard from './LegalBasisCard.jsx';
import LimitsCard from './LimitsCard.jsx';
import MessagesCard from './MessagesCard.jsx';
import OutreachToggleCard from './OutreachToggleCard.jsx';
import SuppressionCard from './suppression/SuppressionCard.jsx';

const IDENTITY_REQUIRED_MESSAGES = {
  companyName: 'Informe o nome da empresa para ativar.',
  cnpj: 'Informe o CNPJ para ativar.',
  partnerBank: 'Informe o banco parceiro para ativar.',
};

const LoadingState = () => (
  <div className="space-y-4" aria-busy="true" aria-label="Carregando a Proteção do WhatsApp">
    <Skeleton className="h-40 w-full rounded-lg" />
    <Skeleton className="h-56 w-full rounded-lg" />
  </div>
);

/**
 * Supervisores: só a lista de não contato (consultar, incluir e remover entradas MANUAL/INVALID_NUMBER).
 * Salvar as configurações e importar listas é só para administradores (a API recusa os demais), então
 * nem carregamos as configurações aqui.
 */
const SuppressionOnlyView = () => (
  <div className="space-y-4">
    <p className="rounded-lg border border-border bg-surface px-4 py-3 text-sm text-muted-foreground">
      Horário de contato, mensagens e limites da Proteção do WhatsApp são definidos pelos administradores. Aqui você cuida
      da lista de não contato.
    </p>
    <SuppressionCard canImport={false} />
  </div>
);

const OutreachSettingsForm = () => {
  const [loadState, setLoadState] = useState({ status: 'loading', error: null });
  const [saved, setSaved] = useState(null);
  const [form, setForm] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [riskAcknowledged, setRiskAcknowledged] = useState(false);

  const load = useCallback(async () => {
    setLoadState({ status: 'loading', error: null });
    try {
      const settings = await fetchOutreachSettings();
      const next = settingsToForm(settings);
      setSaved(next);
      setForm(next);
      setErrors({});
      setLoadState({ status: 'ready', error: null });
    } catch (error) {
      setLoadState({ status: 'error', error: getFriendlyErrorMessage(error, 'Não foi possível carregar as configurações.') });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = useMemo(() => Boolean(form && saved && JSON.stringify(form) !== JSON.stringify(saved)), [form, saved]);
  const identityReady = Boolean(
    form && form.identity.companyName.trim() && isValidCnpj(form.identity.cnpj) && form.identity.partnerBank.trim(),
  );
  const enabling = Boolean(form?.enabled && !saved?.enabled);

  const update = (patch) => {
    setForm((current) => ({ ...current, ...patch }));
    setSaveError(null);
  };

  const handleSave = async () => {
    if (!form) return;
    const nextErrors = validateSettingsForm(form);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setSaveError({ title: 'Revise os campos destacados', description: null, detail: null });
      return;
    }
    if (enabling && !riskAcknowledged) {
      setSaveError({ title: 'Confirme que leu os riscos antes de ativar', description: null, detail: null });
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const result = await saveOutreachSettings(formToSettings(form));
      const next = settingsToForm(result && typeof result === 'object' ? result : formToSettings(form));
      setSaved(next);
      setForm(next);
      setRiskAcknowledged(false);
      toast.success('Proteção do WhatsApp salva');
    } catch (error) {
      const info = extractApiErrorInfo(error);
      const policy = resolveOutreachErrorCopy(info.code, info.details);
      // OUTREACH_IDENTITY_REQUIRED traz `details.missing` (companyName, cnpj, partnerBank): destaca os campos.
      if (policy?.code === 'OUTREACH_IDENTITY_REQUIRED' && Array.isArray(info.details?.missing)) {
        const fieldErrors = Object.fromEntries(
          info.details.missing
            .filter((key) => IDENTITY_REQUIRED_MESSAGES[key])
            .map((key) => [`identity.${key}`, IDENTITY_REQUIRED_MESSAGES[key]]),
        );
        if (Object.keys(fieldErrors).length > 0) setErrors((current) => ({ ...current, ...fieldErrors }));
      }
      // Ligar o legítimo interesse sem a referência do parecer: a API devolve VALIDATION_ERROR com o motivo.
      if (info.details?.reason === 'LEGAL_OPINION_REFERENCE_REQUIRED') {
        setErrors((current) => ({
          ...current,
          'legalBasis.legitimateInterest.reference': 'Informe a referência do parecer jurídico para ligar.',
        }));
      }
      setSaveError(policy ?? { title: 'Não foi possível salvar', description: getFriendlyErrorMessage(error), detail: null });
    } finally {
      setSaving(false);
    }
  };

  if (loadState.status === 'loading' && !form) return <LoadingState />;
  if (loadState.status === 'error' && !form) {
    return (
      <div className="rounded-lg border border-border bg-surface">
        <ErrorState title="Não foi possível abrir a Proteção do WhatsApp" description={loadState.error} onRetry={() => void load()} />
      </div>
    );
  }
  if (!form) return null;

  return (
    <div className="space-y-6">
      <OutreachToggleCard
        enabled={form.enabled}
        savedEnabled={Boolean(saved?.enabled)}
        identityReady={identityReady}
        riskAcknowledged={riskAcknowledged}
        disabled={saving}
        onEnabledChange={(enabled) => update({ enabled })}
        onRiskAcknowledgedChange={setRiskAcknowledged}
      />
      <IdentityCard
        identity={form.identity}
        errors={errors}
        disabled={saving}
        onChange={(key, value) => update({ identity: { ...form.identity, [key]: value } })}
      />
      <LegalBasisCard
        legitimateInterest={form.legitimateInterest}
        savedEnabled={Boolean(saved?.legitimateInterest?.enabled)}
        errors={errors}
        disabled={saving}
        onChange={(patch) => update({ legitimateInterest: { ...form.legitimateInterest, ...patch } })}
      />
      <ContactHoursCard
        timezone={form.timezone}
        contactHours={form.contactHours}
        extraClosedDates={form.extraClosedDates}
        errors={errors}
        disabled={saving}
        onTimezoneChange={(timezone) => update({ timezone })}
        onContactHoursChange={(contactHours) => update({ contactHours })}
        onExtraClosedDatesChange={(extraClosedDates) => update({ extraClosedDates })}
      />
      <MessagesCard
        firstMessageTemplate={form.firstMessageTemplate}
        optOutConfirmation={form.optOutConfirmation}
        identity={form.identity}
        errors={errors}
        disabled={saving}
        onTemplateChange={(firstMessageTemplate) => update({ firstMessageTemplate })}
        onOptOutConfirmationChange={(optOutConfirmation) => update({ optOutConfirmation })}
      />
      <LimitsCard
        limits={form.limits}
        errors={errors}
        disabled={saving}
        onChange={(key, value) => update({ limits: { ...form.limits, [key]: value } })}
      />

      <div className="sticky bottom-0 z-10 -mx-4 space-y-2 border-t border-border bg-background px-4 py-3 sm:mx-0 sm:rounded-lg sm:border sm:px-4">
        {saveError ? (
          <div role="alert" className="flex items-start gap-2 text-sm text-destructive">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>
              <span className="font-medium">{saveError.title}</span>
              {saveError.description ? ` ${saveError.description}` : ''}
              {saveError.detail ? ` ${saveError.detail}` : ''}
            </p>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {dirty ? <span className="mr-auto text-xs text-muted-foreground">Alterações não salvas</span> : null}
          <Button type="button" variant="ghost" disabled={saving || !dirty} onClick={() => { setForm(saved); setErrors({}); setSaveError(null); }}>
            Descartar
          </Button>
          <Button type="button" onClick={() => void handleSave()} disabled={saving || !dirty}>
            {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Save aria-hidden="true" />}
            {saving ? 'Salvando…' : 'Salvar alterações'}
          </Button>
        </div>
      </div>

      <SuppressionCard />
    </div>
  );
};

/**
 * Configurações → Proteção do WhatsApp.
 * Administradores: ligam o início de conversas, identificam a empresa, definem horário, mensagens e limites, e cuidam
 * da lista de não contato (que vale sempre, ligado ou desligado). Supervisores (`canManage=false`): só a lista.
 */
const OutreachSettingsTab = ({ canManage = true }) => (canManage ? <OutreachSettingsForm /> : <SuppressionOnlyView />);

export default OutreachSettingsTab;

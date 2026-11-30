import { useState } from 'react';
import { CheckCircle2, Loader2, Search, Trash2 } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { formatPhone } from '@/lib/phone';

import { checkSuppression, removeSuppression } from '../../api.js';
import { formatDateBR } from '../../lib/consent.js';
import { normalizeBrazilianPhone } from '../../lib/suppressionCsv.js';
import { permanentReasonNote, reasonLabel, REMOVABLE_REASONS } from './reasons.js';

const entryDate = (value) => (value ? formatDateBR(new Date(value)) : null);

/** Consulta se um telefone está em alguma lista de não contato. */
const SuppressionCheck = ({ disabled = false }) => {
  const [phone, setPhone] = useState('');
  const [state, setState] = useState({ status: 'idle', phone: null, entries: [], error: null });
  const [removingId, setRemovingId] = useState(null);

  const runCheck = async (target) => {
    setState({ status: 'loading', phone: target, entries: [], error: null });
    try {
      const result = await checkSuppression(target);
      setState({ status: 'done', phone: target, entries: result.entries, error: null });
    } catch (error) {
      setState({ status: 'error', phone: target, entries: [], error: getFriendlyErrorMessage(error) });
    }
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    const normalized = normalizeBrazilianPhone(phone);
    if (!normalized) {
      setState({ status: 'error', phone: null, entries: [], error: 'Informe um telefone com DDD.' });
      return;
    }
    void runCheck(normalized);
  };

  const handleRemove = async (entry) => {
    setRemovingId(entry.id);
    setState((current) => ({ ...current, error: null }));
    try {
      await removeSuppression(entry.id);
      if (state.phone) await runCheck(state.phone);
    } catch (error) {
      setState((current) => ({ ...current, error: getFriendlyErrorMessage(error) }));
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <section className="space-y-3" aria-labelledby="suppression-check-title">
      <h3 id="suppression-check-title" className="text-sm font-semibold text-foreground">
        Verificar um número
      </h3>
      <form onSubmit={handleSubmit} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex-1 space-y-1.5">
          <Label htmlFor="suppression-check-phone">Telefone</Label>
          <Input
            id="suppression-check-phone"
            inputMode="tel"
            autoComplete="off"
            placeholder="(11) 98765-4321"
            value={phone}
            disabled={disabled}
            onChange={(event) => setPhone(event.target.value)}
          />
        </div>
        <Button type="submit" variant="outline" disabled={disabled || state.status === 'loading' || !phone.trim()}>
          {state.status === 'loading' ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Search aria-hidden="true" />}
          Verificar
        </Button>
      </form>

      <div aria-live="polite" className="space-y-2">
        {/* Erros da consulta e da remoção (a remoção mantém o resultado da consulta na tela). */}
        {state.error ? (
          <p className="text-sm text-destructive" role="alert">
            {state.error}
          </p>
        ) : null}
        {state.status === 'done' && state.entries.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-success-soft-foreground">
            <CheckCircle2 className="size-4" aria-hidden="true" />
            {formatPhone(state.phone) ?? state.phone} não está em nenhuma lista.
          </p>
        ) : null}
        {state.status === 'done' && state.entries.length > 0 ? (
          <div className="space-y-2">
            <p className="text-sm font-medium text-foreground">
              {formatPhone(state.phone) ?? state.phone} está na lista de não contato:
            </p>
            <ul className="divide-y divide-border rounded-md border border-border">
              {state.entries.map((entry) => {
                const removable = entry.id && REMOVABLE_REASONS.includes(String(entry.reason ?? '').toUpperCase());
                const created = entryDate(entry.createdAt);
                const expires = entryDate(entry.expiresAt);
                const permanentNote = permanentReasonNote(entry.reason);
                return (
                  <li key={entry.id ?? `${entry.reason}-${entry.createdAt}`} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-foreground">{reasonLabel(entry.reason)}</p>
                      <p className="text-xs text-muted-foreground">
                        {[entry.source, created ? `desde ${created}` : null, expires ? `até ${expires}` : null].filter(Boolean).join(' · ')}
                      </p>
                    </div>
                    {removable ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={disabled || removingId === entry.id}
                        onClick={() => void handleRemove(entry)}
                      >
                        <Trash2 aria-hidden="true" />
                        Remover
                      </Button>
                    ) : permanentNote ? (
                      <span className="text-xs text-muted-foreground">{permanentNote}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
};

export default SuppressionCheck;

import { useState } from 'react';
import { Loader2, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';
import { formatPhone } from '@/lib/phone';

import { addSuppression } from '../../api.js';
import { normalizeBrazilianPhone } from '../../lib/suppressionCsv.js';
import { reasonLabel, SINGLE_REASONS } from './reasons.js';

/** Adiciona um telefone à lista de não contato. */
const SuppressionAdd = ({ disabled = false }) => {
  const [phone, setPhone] = useState('');
  const [reason, setReason] = useState('MANUAL');
  const [source, setSource] = useState('');
  const [state, setState] = useState({ status: 'idle', message: null });

  const handleSubmit = async (event) => {
    event.preventDefault();
    const normalized = normalizeBrazilianPhone(phone);
    if (!normalized) {
      setState({ status: 'error', message: 'Informe um telefone com DDD.' });
      return;
    }
    setState({ status: 'loading', message: null });
    try {
      // Sem observação, a API registra quem cadastrou (manual:<usuário>).
      const result = await addSuppression({ phone: normalized, reason, source: source.trim() || undefined });
      const label = formatPhone(normalized) ?? normalized;
      // 200 com `created: false` = o número já estava na lista com esse motivo.
      setState({
        status: 'done',
        message: result?.created === false ? `${label} já estava na lista.` : `${label} foi adicionado à lista.`,
      });
      setPhone('');
      setSource('');
    } catch (error) {
      setState({ status: 'error', message: getFriendlyErrorMessage(error) });
    }
  };

  const busy = disabled || state.status === 'loading';

  return (
    <section className="space-y-3" aria-labelledby="suppression-add-title">
      <h3 id="suppression-add-title" className="text-sm font-semibold text-foreground">
        Adicionar um número
      </h3>
      <form onSubmit={handleSubmit} className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="suppression-add-phone">Telefone</Label>
          <Input
            id="suppression-add-phone"
            inputMode="tel"
            autoComplete="off"
            placeholder="(11) 98765-4321"
            value={phone}
            disabled={busy}
            onChange={(event) => setPhone(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="suppression-add-reason">Motivo</Label>
          <Select value={reason} onValueChange={setReason} disabled={busy}>
            <SelectTrigger id="suppression-add-reason" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SINGLE_REASONS.map((item) => (
                <SelectItem key={item} value={item}>
                  {reasonLabel(item)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5 md:col-span-2">
          <Label htmlFor="suppression-add-source">Observação (opcional)</Label>
          <Input
            id="suppression-add-source"
            autoComplete="off"
            placeholder="Ex.: pediu por telefone em 25/11 para não ser contatado"
            value={source}
            disabled={busy}
            onChange={(event) => setSource(event.target.value)}
          />
        </div>
        <div className="md:col-span-2">
          <Button type="submit" variant="outline" disabled={busy || !phone.trim()}>
            {state.status === 'loading' ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
            Adicionar à lista
          </Button>
        </div>
      </form>
      <p aria-live="polite" className={state.status === 'error' ? 'text-sm text-destructive' : 'text-sm text-success-soft-foreground'}>
        {state.message}
      </p>
    </section>
  );
};

export default SuppressionAdd;

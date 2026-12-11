import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet.jsx';
import { useClipboard } from '@/hooks/use-clipboard.js';
import { apiDelete, apiGet, apiPost, buildUrl } from '@/lib/api.js';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

import type { WhatsAppNumber } from '../../hooks/useWhatsAppNumbers';

type Credential = { id: string; numberChanged: boolean };
type Queue = {
  pending: number; sent: number; failed: number; expired: number; nextAttemptAt: string | null;
  reasons: Array<{ code: string; count: number }>;
};
type WebhookSettings = { canGenerate: boolean; credential: Credential | null; queue?: Queue | null };

// Motivos pelos quais uma mensagem da fila não saiu (códigos da política de envio).
const REASONS: Record<string, string> = {
  OUTREACH_PACING: 'intervalo mínimo entre primeiros contatos',
  OUTREACH_DAILY_CAP_REACHED: 'limite diário do número',
  OUTREACH_TENANT_DAILY_CAP_REACHED: 'limite diário da empresa',
  NUMBER_TOO_NEW: 'número ainda em aquecimento',
  NUMBER_RESTRICTED: 'número com envio restrito',
  OUTSIDE_CONTACT_HOURS: 'fora do horário de contato',
  INSTANCE_DISCONNECTED: 'número desconectado',
  INSTANCE_NOT_CONNECTED: 'número desconectado',
  RATE_LIMITED: 'muitas mensagens ao mesmo tempo',
  FIRST_MESSAGE_NONCOMPLIANT: 'texto fora das regras do primeiro contato',
  CONTACT_FOLLOW_UP_TOO_SOON: 'contato já recebeu mensagem há menos de 72 horas',
  CONTACT_COOLDOWN: 'contato em pausa por não responder',
  CONTACT_OPTED_OUT: 'contato pediu para não receber',
  CONTACT_SUPPRESSED: 'contato em lista de bloqueio',
  WEBHOOK_NUMBER_CHANGED: 'o número mudou depois de gerar o token',
  QUEUE_ORDER: 'esperou a vez e o prazo acabou',
  UNEXPECTED: 'falha inesperada',
};
const hourMinute = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });

const exampleBody = JSON.stringify({
  to: 'TELEFONE_DO_LEAD_COM_DDI_E_DDD',
  eventId: 'ID_DA_CHAMADA-enviar-whatsapp',
  priority: 'high',
  text: 'Olá! Aqui é da NOME_DA_EMPRESA. Conforme solicitado na ligação, podemos continuar por aqui. Para deixar de receber mensagens, responda SAIR.',
}, null, 2);

const CopyField = ({ label, value }: { label: string; value: string }) => {
  const { copy } = useClipboard();
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        <Button type="button" variant="outline" size="sm" aria-label={`Copiar ${label}`} onClick={() => void copy(value)}>
          <Copy aria-hidden="true" />
          Copiar
        </Button>
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-md border border-border bg-surface-sunken p-3 text-xs">{value}</pre>
    </div>
  );
};

const QueueSummary = ({ queue }: { queue: Queue }) => {
  const stopped = queue.failed + queue.expired;
  return (
    <section aria-label="Fila de mensagens da URA" className="space-y-2 rounded-lg border border-border p-3">
      <p className="text-sm font-medium">Mensagens da URA nas últimas 24 horas</p>
      <dl className="grid grid-cols-3 gap-2 text-sm">
        <div><dt className="text-xs text-muted-foreground">Enviadas</dt><dd className="font-semibold tabular-nums">{queue.sent}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Na fila</dt><dd className="font-semibold tabular-nums">{queue.pending}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Não saíram</dt><dd className="font-semibold tabular-nums">{stopped}</dd></div>
      </dl>
      {queue.pending > 0 && queue.nextAttemptAt ? (
        <p className="text-xs text-muted-foreground">Próxima tentativa às {hourMinute.format(new Date(queue.nextAttemptAt))}. A fila respeita o intervalo e os limites diários do número.</p>
      ) : null}
      {queue.reasons.length ? (
        <p className="text-xs text-muted-foreground">
          Motivos das que não saíram: {queue.reasons.map((reason) => `${REASONS[reason.code] ?? reason.code} (${reason.count})`).join(', ')}.
        </p>
      ) : null}
    </section>
  );
};

const NumberWebhookSheet = ({ number, onClose }: { number: WhatsAppNumber; onClose: () => void }) => {
  const base = `/api/integrations/whatsapp/instances/${encodeURIComponent(number.id)}`;
  const credentialPath = `${base}/webhook-credential`;
  const sendUrl = new URL(buildUrl(`${base}/webhook`), window.location.origin).href;

  const [settings, setSettings] = useState<WebhookSettings | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    apiGet(credentialPath, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setSettings(data);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(getFriendlyErrorMessage(cause, 'Não foi possível carregar a integração.'));
      });
    return () => controller.abort();
  }, [attempt, credentialPath]);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const { data } = await apiPost(credentialPath, {});
      setToken(data.token);
      setSettings({ canGenerate: true, credential: { id: data.id, numberChanged: false } });
    } catch (cause) {
      setError(getFriendlyErrorMessage(cause, 'Não foi possível gerar o token.'));
      setAttempt((previous) => previous + 1);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await apiDelete(`${credentialPath}/${encodeURIComponent(id)}`);
      setToken(null);
      setConfirmRevoke(false);
      setSettings(null);
      setAttempt((previous) => previous + 1);
    } catch (cause) {
      setError(getFriendlyErrorMessage(cause, 'Não foi possível revogar o token.'));
    } finally {
      setBusy(false);
    }
  };

  const credential = settings?.credential;
  return (
    <Sheet open onOpenChange={(open: boolean) => { if (!open && !busy) onClose(); }}>
      <SheetContent side="right" className="w-full gap-0 overflow-y-auto sm:max-w-lg">
        <SheetHeader className="border-b border-border px-6 py-5">
          <SheetTitle className="pr-8">Integrar com a Kitvox</SheetTitle>
          <SheetDescription className="break-words">{number.name}{number.phone ? ` · ${number.phone}` : ''}</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-6 py-5">
          <p className="text-sm text-muted-foreground">No fluxo da URA, use uma requisição <strong>POST</strong> com os dados abaixo.</p>
          <CopyField label="URL do webhook" value={sendUrl} />

          {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
          {!settings && !error ? <p role="status" className="text-sm text-muted-foreground">Carregando token…</p> : null}
          {!settings && error ? (
            <Button type="button" variant="outline" onClick={() => { setError(null); setAttempt((previous) => previous + 1); }}>
              Tentar novamente
            </Button>
          ) : null}
          {settings && !credential ? (
            <div className="space-y-2">
              <Button type="button" disabled={!settings.canGenerate || busy} onClick={() => void generate()}>
                {busy ? 'Gerando…' : 'Gerar token'}
              </Button>
              {!settings.canGenerate ? <p className="text-sm text-muted-foreground">Conecte este número para gerar o token.</p> : null}
            </div>
          ) : null}
          {token ? (
            <div className="space-y-2 rounded-lg border border-border p-3">
              <CopyField label="Valor de Authorization" value={`Bearer ${token}`} />
              <p className="text-xs text-muted-foreground">Copie agora. O token só aparece nesta tela após ser gerado.</p>
            </div>
          ) : null}
          {credential && !token ? (
            <p className="text-sm text-muted-foreground">
              {credential.numberChanged ? 'O número mudou. Revogue o token anterior e gere outro para este número.' : 'Já existe um token. Para obter um novo, revogue o atual.'}
            </p>
          ) : null}
          {credential && !confirmRevoke ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirmRevoke(true)}>Revogar token</Button>
          ) : null}
          {credential && confirmRevoke ? (
            <div className="space-y-2 rounded-lg border border-border p-3">
              <p className="text-sm">O token atual deixará de funcionar na URA assim que for revogado.</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void revoke(credential.id)}>
                  {busy ? 'Revogando…' : 'Confirmar revogação'}
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRevoke(false)}>Cancelar</Button>
              </div>
            </div>
          ) : null}

          {settings?.queue ? <QueueSummary queue={settings.queue} /> : null}

          <CopyField label="Valor de Content-Type" value="application/json" />
          <CopyField label="Corpo JSON" value={exampleBody} />
          <p className="text-xs text-muted-foreground">
            Troque o telefone e o ID da chamada pelas variáveis da Kitvox. Mantenha o mesmo eventId se a URA repetir o disparo. Preencha o nome da sua empresa na mensagem.
          </p>
          <p className="text-xs text-muted-foreground">
            <strong>priority</strong> é opcional: use <code>high</code> para quem aceitou a oferta na ligação, <code>low</code> para quem não atendeu; sem o campo, vale <code>normal</code>.
            Quando o número atinge o intervalo ou o limite de envio, a mensagem fica na fila (resposta 202) e sai sozinha, primeiro as de prioridade alta.
          </p>
        </div>
      </SheetContent>
    </Sheet>
  );
};

export default NumberWebhookSheet;

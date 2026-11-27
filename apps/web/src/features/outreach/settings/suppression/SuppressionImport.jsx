import { useRef, useState } from 'react';
import { FileUp, Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.jsx';
import { getFriendlyErrorMessage } from '@/lib/errors.js';

import { importSuppressions } from '../../api.js';
import { parseSuppressionFile, readFileAsText } from '../../lib/suppressionCsv.js';
import { IMPORT_REASONS, reasonLabel } from './reasons.js';

const formatCount = (value) => new Intl.NumberFormat('pt-BR').format(value);

const plural = (count, singular, pluralForm) => `${formatCount(count)} ${count === 1 ? singular : pluralForm}`;

/** Importa uma lista (Não Me Perturbe, lista estadual ou planilha da empresa) e mostra o resultado. */
const SuppressionImport = ({ disabled = false }) => {
  const fileInputRef = useRef(null);
  const [reason, setReason] = useState('NAO_ME_PERTURBE');
  const [source, setSource] = useState('');
  const [parsed, setParsed] = useState(null);
  const [state, setState] = useState({ status: 'idle', progress: null, result: null, error: null });

  const handleFile = async (file) => {
    setState({ status: 'idle', progress: null, result: null, error: null });
    if (!file) {
      setParsed(null);
      return;
    }
    try {
      const text = await readFileAsText(file);
      setParsed({ fileName: file.name, ...parseSuppressionFile(text) });
    } catch {
      setParsed(null);
      setState({ status: 'error', progress: null, result: null, error: 'Não foi possível ler o arquivo. Use CSV ou TXT.' });
    }
  };

  const handleImport = async () => {
    if (!parsed?.phones.length || !source.trim()) return;
    setState({ status: 'loading', progress: { done: 0, total: parsed.phones.length }, result: null, error: null });
    try {
      const result = await importSuppressions({
        phones: parsed.phones,
        reason,
        source: source.trim(),
        onProgress: (done, total) => setState((current) => ({ ...current, progress: { done, total } })),
      });
      setState({ status: 'done', progress: null, result, error: null });
      setParsed(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (error) {
      // Os lotes anteriores ao erro já foram gravados; importar de novo não duplica (a API conta como repetidos).
      setState((current) => {
        const done = current.progress?.done ?? 0;
        const message = getFriendlyErrorMessage(error);
        return {
          status: 'error',
          progress: null,
          result: null,
          error:
            done > 0
              ? `${message} ${formatCount(done)} de ${formatCount(current.progress.total)} números já foram importados; importe o arquivo de novo para concluir (os já cadastrados não se repetem).`
              : message,
        };
      });
    }
  };

  const busy = disabled || state.status === 'loading';
  const sourceMissing = !source.trim();

  return (
    <section className="space-y-3" aria-labelledby="suppression-import-title">
      <h3 id="suppression-import-title" className="text-sm font-semibold text-foreground">
        Importar lista
      </h3>
      <p className="text-xs text-muted-foreground">
        Arquivo CSV ou TXT com um telefone por linha (ou uma coluna “telefone”). Números repetidos ou já cadastrados não
        são duplicados.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="suppression-import-reason">Tipo de lista</Label>
          <Select value={reason} onValueChange={setReason} disabled={busy}>
            <SelectTrigger id="suppression-import-reason" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {IMPORT_REASONS.map((item) => (
                <SelectItem key={item} value={item}>
                  {reasonLabel(item)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="suppression-import-source">Origem da lista</Label>
          <Input
            id="suppression-import-source"
            autoComplete="off"
            placeholder="Ex.: Não Me Perturbe, exportada em 25/11/2026"
            value={source}
            disabled={busy}
            onChange={(event) => setSource(event.target.value)}
            aria-describedby="suppression-import-source-help"
          />
          <p id="suppression-import-source-help" className="text-xs text-muted-foreground">
            Obrigatório: fica registrado como prova de onde veio cada número.
          </p>
        </div>
        <div className="space-y-1.5 md:col-span-2">
          <Label htmlFor="suppression-import-file">Arquivo</Label>
          <Input
            id="suppression-import-file"
            ref={fileInputRef}
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            disabled={busy}
            onChange={(event) => void handleFile(event.target.files?.[0] ?? null)}
          />
        </div>
      </div>

      {parsed ? (
        <p className="text-sm text-foreground" role="status">
          {parsed.phones.length > 0
            ? `${plural(parsed.phones.length, 'número encontrado', 'números encontrados')} em ${parsed.fileName}.`
            : `Nenhum telefone válido em ${parsed.fileName}.`}
          {parsed.invalidRows > 0 ? ` ${plural(parsed.invalidRows, 'linha ignorada', 'linhas ignoradas')} (sem telefone válido).` : ''}
          {parsed.duplicateRows > 0 ? ` ${plural(parsed.duplicateRows, 'repetido', 'repetidos')} no arquivo.` : ''}
        </p>
      ) : null}

      <Button type="button" variant="outline" disabled={busy || !parsed?.phones.length || sourceMissing} onClick={() => void handleImport()}>
        {state.status === 'loading' ? <Loader2 className="animate-spin" aria-hidden="true" /> : <FileUp aria-hidden="true" />}
        {state.status === 'loading' && state.progress
          ? `Importando ${formatCount(state.progress.done)} de ${formatCount(state.progress.total)}…`
          : 'Importar'}
      </Button>

      <div aria-live="polite">
        {state.status === 'error' && state.error ? (
          <p className="text-sm text-destructive" role="alert">
            {state.error}
          </p>
        ) : null}
        {state.status === 'done' && state.result ? (
          <dl className="grid grid-cols-3 gap-2 rounded-md bg-surface-sunken p-3 text-center text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Importados</dt>
              <dd className="font-semibold tabular-nums text-foreground">{formatCount(state.result.imported)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Já estavam na lista</dt>
              <dd className="font-semibold tabular-nums text-foreground">{formatCount(state.result.duplicates)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Inválidos</dt>
              <dd className="font-semibold tabular-nums text-foreground">{formatCount(state.result.invalid)}</dd>
            </div>
          </dl>
        ) : null}
      </div>
    </section>
  );
};

export default SuppressionImport;

import { createReadStream } from 'node:fs';
import { open, rename, stat, type FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import type { Logger } from 'pino';

import { writeFileAtomic } from '../instances/auth-state.js';

/**
 * - `pending`: envio em andamento NESTE processo (o registro "p" já está no journal).
 * - `done`: envio concluído; a resposta é devolvida a quem repetir a chave.
 * - `unknown`: o boot encontrou um "p" sem conclusão — o processo anterior morreu no meio do envio, que pode ou não
 *   ter saído. Nunca reenviamos: quem repetir a chave recebe IdempotencyInDoubtError até a chave expirar.
 */
type Entry<T> =
  | { state: 'pending'; expiresAt: number }
  | { state: 'done'; value: T; expiresAt: number }
  | { state: 'unknown'; expiresAt: number };

/** Linha do journal: `p` = em andamento, `d` = concluído (com a resposta), `x` = falhou antes de sair (apaga). */
type JournalRecord = { k: string; s: 'p' | 'd' | 'x'; e?: number; v?: unknown };

export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 50_000;
/** Compacta quando as linhas acrescentadas desde a última compactação passam de max(este valor, 2 × chaves vivas). */
const COMPACT_MIN_LINES = 1_000;
/** Teto do journal lido no boot. Acima disso (só por defeito) ele vai para quarentena e a idempotência recomeça vazia. */
const MAX_JOURNAL_BYTES = 128 * 1024 * 1024;
/** Linha maior que isto não é um registro nosso (chave + resposta de envio cabem em bem menos). */
const MAX_LINE_LENGTH = 16 * 1024;

/** A chave pertence a um envio que estava em andamento quando o broker caiu: o resultado é desconhecido. */
export class IdempotencyInDoubtError extends Error {
  constructor(readonly key: string) {
    super('Envio com esta Idempotency-Key estava em andamento quando o broker reiniciou; o resultado é desconhecido');
    this.name = 'IdempotencyInDoubtError';
  }
}

export type IdempotencyJournalOptions<T> = {
  /** Arquivo append-only (JSON por linha), ex.: `BROKER_DATA_DIR/idempotency.jsonl`. */
  file: string;
  logger: Logger;
  /** Valida a resposta guardada ao recarregar (linha com valor inválido é tratada como corrompida). */
  isValue: (value: unknown) => value is T;
};

export type IdempotencyStoreOptions<T> = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  /** Sem journal a idempotência fica só em memória (um restart esquece as chaves). */
  journal?: IdempotencyJournalOptions<T>;
};

export type IdempotentTaskContext = {
  /**
   * Chamar imediatamente ANTES do efeito irreversível (o envio ao WhatsApp): grava a chave como "em andamento" no
   * journal e espera a escrita chegar ao sistema operacional. Validações e consultas anteriores não precisam dela —
   * se falharem, nada foi gravado.
   */
  beginSend(): Promise<void>;
};

const NOOP_CONTEXT: IdempotentTaskContext = { beginSend: async () => undefined };

const isJournalRecord = (value: unknown): value is JournalRecord => {
  const record = value as Partial<JournalRecord> | null;
  if (!record || typeof record !== 'object' || typeof record.k !== 'string' || !record.k) return false;
  if (record.s === 'x') return true;
  return (record.s === 'p' || record.s === 'd') && typeof record.e === 'number' && Number.isFinite(record.e);
};

/**
 * Guarda a resposta de envios bem-sucedidos por `Idempotency-Key` (a API manda o id interno da mensagem).
 * Repetição com a mesma chave dentro do TTL devolve a resposta guardada sem reenviar; chamadas simultâneas
 * com a mesma chave compartilham a mesma execução. Falhas não são guardadas (a API pode tentar de novo).
 *
 * Com `journal`, cada mudança vira uma linha num arquivo append-only, gravada ANTES do envio ("p") e depois dele
 * ("d" com a resposta, ou "x" se falhou) — um OOM/SIGKILL no meio não faz um retry da API duplicar a mensagem.
 * Sem `fsync` por envio: a linha chega ao kernel antes do `sendMessage`, e o kernel sobrevive à morte do processo
 * (o caso que importa aqui). Queda da máquina inteira pode perder as últimas linhas; o `fsync` em todo envio
 * custaria milissegundos por mensagem em volume de rede (Railway) para cobrir só esse caso. A compactação (rara)
 * reescreve o arquivo com escrita atômica + `fsync`.
 */
export class IdempotencyStore<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private handle: FileHandle | null = null;
  /** Fila das escritas no journal (append e compactação nunca se cruzam). */
  private writes: Promise<void> = Promise.resolve();
  private linesSinceCompaction = 0;
  private compactionQueued = false;

  constructor(private readonly options: IdempotencyStoreOptions<T> = {}) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get ttlMs(): number {
    return this.options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  }

  private get maxEntries(): number {
    return this.options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  private lookup(key: string): Entry<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Resposta guardada (só envios concluídos). */
  get(key: string): T | undefined {
    const entry = this.lookup(key);
    return entry?.state === 'done' ? entry.value : undefined;
  }

  /** Quantas chaves herdadas do boot estão "em dúvida" (para log e testes). */
  inDoubtCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.state === 'unknown') count += 1;
    return count;
  }

  async run(
    key: string | null | undefined,
    task: (context: IdempotentTaskContext) => Promise<T>,
  ): Promise<{ value: T; replayed: boolean }> {
    if (!key) return { value: await task(NOOP_CONTEXT), replayed: false };

    const stored = this.lookup(key);
    if (stored?.state === 'done') return { value: stored.value, replayed: true };

    const running = this.inflight.get(key);
    if (running) return { value: await running, replayed: true };

    // `unknown` (herdado do boot) ou um `pending` sem execução viva: o envio pode ter saído. Nunca reenviar.
    if (stored) throw new IdempotencyInDoubtError(key);

    let begun = false;
    const context: IdempotentTaskContext = {
      beginSend: async () => {
        if (begun) return;
        begun = true;
        const expiresAt = this.now() + this.ttlMs;
        this.setEntry(key, { state: 'pending', expiresAt });
        await this.append({ k: key, s: 'p', e: expiresAt });
      },
    };

    const promise = task(context);
    this.inflight.set(key, promise);
    try {
      const value = await promise;
      const expiresAt = this.now() + this.ttlMs;
      this.setEntry(key, { state: 'done', value, expiresAt });
      await this.append({ k: key, s: 'd', e: expiresAt, v: value });
      return { value, replayed: false };
    } catch (error) {
      if (begun) {
        this.entries.delete(key);
        await this.append({ k: key, s: 'x' });
      }
      throw error;
    } finally {
      this.inflight.delete(key);
    }
  }

  private setEntry(key: string, entry: Entry<T>): void {
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
  }

  /** Esquece as chaves de uma instância apagada (e as tira do disco na próxima compactação, agendada aqui). */
  deleteByPrefix(prefix: string): void {
    let removed = 0;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.scheduleCompaction();
  }

  // -------------------------------------------------------------------------------------------
  // Journal
  // -------------------------------------------------------------------------------------------

  /**
   * Boot: recarrega o journal (última linha de cada chave vale), descarta expirados e linhas ilegíveis e reescreve
   * o arquivo compactado. Nunca lança: arquivo ilegível vai para quarentena (`*.corrupt-<timestamp>`) e a
   * idempotência segue com o que deu para ler.
   */
  async load(): Promise<void> {
    const journal = this.options.journal;
    if (!journal) return;
    const { file, logger } = journal;

    let invalidLines = 0;
    let quarantine = false;
    try {
      const { size } = await stat(file);
      if (size > MAX_JOURNAL_BYTES) {
        logger.error({ file, size, limit: MAX_JOURNAL_BYTES }, 'journal de idempotência grande demais: ignorado');
        quarantine = true;
      } else {
        const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
        for await (const line of lines) {
          if (!line.trim()) continue;
          if (line.length > MAX_LINE_LENGTH || !this.applyLine(line, journal.isValue)) invalidLines += 1;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error({ error, file }, 'falha ao ler o journal de idempotência: seguindo com o que foi lido');
        quarantine = true;
      }
    }

    if (invalidLines > 0) {
      // Uma linha final cortada é esperada depois de um SIGKILL no meio de uma escrita (o envio dela não saiu).
      logger.warn({ file, invalidLines }, 'linhas ilegíveis no journal de idempotência: ignoradas');
      quarantine = true;
    }
    if (quarantine) {
      const target = `${file}.corrupt-${Date.now()}`;
      await rename(file, target).then(
        () => logger.warn({ quarantine: target }, 'cópia do journal de idempotência guardada para diagnóstico'),
        () => undefined,
      );
    }

    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }

    const inDoubt = this.inDoubtCount();
    if (inDoubt > 0) {
      logger.warn(
        { inDoubt },
        'envios em andamento quando o broker parou: retry com a mesma Idempotency-Key recebe SEND_OUTCOME_UNKNOWN (sem reenvio)',
      );
    }
    logger.info({ keys: this.entries.size, inDoubt }, 'journal de idempotência carregado');

    this.scheduleCompaction();
    await this.writes;
  }

  /** Aplica uma linha do journal; `false` = linha inválida. */
  private applyLine(line: string, isValue: (value: unknown) => value is T): boolean {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isJournalRecord(record)) return false;
    switch (record.s) {
      case 'x':
        this.entries.delete(record.k);
        return true;
      case 'p':
        // Reordena (delete + set) para que o corte por maxEntries descarte as chaves mais antigas.
        this.entries.delete(record.k);
        this.entries.set(record.k, { state: 'unknown', expiresAt: record.e! });
        return true;
      case 'd':
        if (!isValue(record.v)) return false;
        this.entries.delete(record.k);
        this.entries.set(record.k, { state: 'done', value: record.v, expiresAt: record.e! });
        return true;
    }
  }

  /** Acrescenta uma linha (em série). Falha de disco vai para o log: a idempotência continua valendo em memória. */
  private append(record: JournalRecord): Promise<void> {
    const journal = this.options.journal;
    if (!journal) return Promise.resolve();
    const line = `${JSON.stringify(record)}\n`;
    this.writes = this.writes.then(async () => {
      try {
        this.handle ??= await open(journal.file, 'a', 0o600);
        await this.handle.write(line);
        this.linesSinceCompaction += 1;
      } catch (error) {
        journal.logger.error({ error, file: journal.file }, 'falha ao gravar o journal de idempotência');
        await this.closeHandle();
      }
    });
    const written = this.writes;
    if (this.linesSinceCompaction + 1 > Math.max(COMPACT_MIN_LINES, this.entries.size * 2)) this.scheduleCompaction();
    return written;
  }

  private scheduleCompaction(): void {
    const journal = this.options.journal;
    if (!journal || this.compactionQueued) return;
    this.compactionQueued = true;
    this.writes = this.writes.then(async () => {
      this.compactionQueued = false;
      try {
        await this.compact(journal.file);
      } catch (error) {
        journal.logger.error({ error, file: journal.file }, 'falha ao compactar o journal de idempotência');
      }
    });
  }

  /** Reescreve o journal só com as chaves vivas (temporário + fsync + rename). */
  private async compact(file: string): Promise<void> {
    const now = this.now();
    const lines: string[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        continue;
      }
      // `pending` (envio no ar agora) e `unknown` continuam "em andamento" no disco.
      const record: JournalRecord =
        entry.state === 'done' ? { k: key, s: 'd', e: entry.expiresAt, v: entry.value } : { k: key, s: 'p', e: entry.expiresAt };
      lines.push(JSON.stringify(record));
    }
    // O handle aponta para o arquivo antigo: fecha antes do rename e reabre na próxima escrita.
    await this.closeHandle();
    await writeFileAtomic(file, lines.length > 0 ? `${lines.join('\n')}\n` : '', { fsync: true });
    this.linesSinceCompaction = 0;
  }

  private async closeHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    await handle?.close().catch(() => undefined);
  }

  /** Espera as escritas pendentes e fecha o arquivo (uma escrita posterior reabre). */
  async close(): Promise<void> {
    await this.writes;
    await this.closeHandle();
  }
}

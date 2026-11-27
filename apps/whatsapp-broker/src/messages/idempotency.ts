type Entry<T> = { value: T; expiresAt: number };

/**
 * Guarda a resposta de envios bem-sucedidos por `Idempotency-Key` (a API manda o id interno da mensagem).
 * Repetição com a mesma chave dentro do TTL devolve a resposta guardada sem reenviar; chamadas simultâneas
 * com a mesma chave compartilham a mesma execução. Falhas não são guardadas (a API pode tentar de novo).
 * Fica em memória: um restart do broker esquece as chaves.
 */
export class IdempotencyStore<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(
    private readonly options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async run(key: string | null | undefined, task: () => Promise<T>): Promise<{ value: T; replayed: boolean }> {
    if (!key) return { value: await task(), replayed: false };

    const stored = this.get(key);
    if (stored !== undefined) return { value: stored, replayed: true };

    const running = this.inflight.get(key);
    if (running) return { value: await running, replayed: true };

    const promise = task();
    this.inflight.set(key, promise);
    try {
      const value = await promise;
      this.set(key, value);
      return { value, replayed: false };
    } finally {
      this.inflight.delete(key);
    }
  }

  private set(key: string, value: T): void {
    const maxEntries = this.options.maxEntries ?? 50_000;
    while (this.entries.size >= maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: this.now() + (this.options.ttlMs ?? 24 * 60 * 60 * 1000) });
  }

  deleteByPrefix(prefix: string): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}

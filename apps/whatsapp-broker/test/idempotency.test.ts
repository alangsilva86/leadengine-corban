import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IdempotencyInDoubtError, IdempotencyStore } from '../src/messages/idempotency.js';
import { silentLogger } from './helpers.js';

type Result = { id: string };
const isResult = (value: unknown): value is Result => typeof (value as Result | null)?.id === 'string';

describe('IdempotencyStore com journal em disco', () => {
  let dir: string;
  let file: string;
  let now: number;
  let stores: IdempotencyStore<Result>[] = [];

  const makeStore = (options: { maxEntries?: number } = {}) => {
    const store = new IdempotencyStore<Result>({
      ttlMs: 1_000,
      now: () => now,
      ...options,
      journal: { file, logger: silentLogger, isValue: isResult },
    });
    stores.push(store);
    return store;
  };

  const lines = async () => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'wa-idem-'));
    file = path.join(dir, 'idempotency.jsonl');
    now = 0;
  });

  afterEach(async () => {
    await Promise.all(stores.map((store) => store.close()));
    stores = [];
    await rm(dir, { recursive: true, force: true });
  });

  it('grava "em andamento" ANTES do envio e o resultado depois; recarrega no boot', async () => {
    const store = makeStore();
    await store.load();
    let seenBeforeSend: Record<string, unknown>[] = [];
    await store.run('k1', async (context) => {
      await context.beginSend();
      seenBeforeSend = await lines();
      return { id: 'WA1' };
    });
    expect(seenBeforeSend).toEqual([{ k: 'k1', s: 'p', e: 1_000 }]);
    expect(await lines()).toEqual([
      { k: 'k1', s: 'p', e: 1_000 },
      { k: 'k1', s: 'd', e: 1_000, v: { id: 'WA1' } },
    ]);
    await store.close();

    const reloaded = makeStore();
    await reloaded.load();
    let calls = 0;
    expect(await reloaded.run('k1', async () => ({ id: `novo-${++calls}` }))).toEqual({ value: { id: 'WA1' }, replayed: true });
    expect(calls).toBe(0);
    // O boot compacta: uma linha por chave viva.
    expect(await lines()).toEqual([{ k: 'k1', s: 'd', e: 1_000, v: { id: 'WA1' } }]);
  });

  it('"em andamento" sem conclusão (processo morto no meio) → em dúvida no boot: nunca reenvia', async () => {
    const crashed = makeStore();
    await crashed.load();
    let sending!: () => void;
    void crashed.run('k1', async (context) => {
      await context.beginSend();
      await new Promise<void>((resolve) => {
        sending = resolve;
      });
      return { id: 'WA1' };
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sending).toBeTypeOf('function');
    // SIGKILL: nada mais é gravado por este processo.

    const booted = makeStore();
    await booted.load();
    expect(booted.inDoubtCount()).toBe(1);
    let calls = 0;
    await expect(booted.run('k1', async () => ({ id: `x${++calls}` }))).rejects.toBeInstanceOf(IdempotencyInDoubtError);
    await expect(booted.run('k1', async () => ({ id: `x${++calls}` }))).rejects.toBeInstanceOf(IdempotencyInDoubtError);
    expect(calls).toBe(0);
    // Outras chaves seguem normais.
    expect(await booted.run('k2', async () => ({ id: 'WA2' }))).toEqual({ value: { id: 'WA2' }, replayed: false });

    // A dúvida sobrevive a mais um restart e só termina com o TTL.
    await booted.close();
    const again = makeStore();
    await again.load();
    expect(again.inDoubtCount()).toBe(1);
    now = 1_000;
    await again.close();
    const expired = makeStore();
    await expired.load();
    expect(expired.inDoubtCount()).toBe(0);
    expect(await expired.run('k1', async () => ({ id: 'WA3' }))).toEqual({ value: { id: 'WA3' }, replayed: false });
    sending();
  });

  it('falha depois de beginSend apaga a chave (retry permitido, inclusive após restart)', async () => {
    const store = makeStore();
    await store.load();
    await expect(
      store.run('k1', async (context) => {
        await context.beginSend();
        throw new Error('SEND_FAILED');
      }),
    ).rejects.toThrow('SEND_FAILED');
    expect((await lines()).map((line) => line.s)).toEqual(['p', 'x']);
    await store.close();

    const reloaded = makeStore();
    await reloaded.load();
    expect(reloaded.inDoubtCount()).toBe(0);
    expect(await reloaded.run('k1', async () => ({ id: 'WA2' }))).toEqual({ value: { id: 'WA2' }, replayed: false });
  });

  it('falha antes de beginSend (validação, destinatário) não grava nada', async () => {
    const store = makeStore();
    await store.load();
    await expect(store.run('k1', async () => Promise.reject(new Error('INVALID_TO')))).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('');
  });

  it('journal corrompido (linha cortada, lixo, valor inválido) não derruba o boot: lê o que dá e guarda cópia', async () => {
    await writeFile(
      file,
      [
        JSON.stringify({ k: 'ok', s: 'd', e: 1_000, v: { id: 'WA1' } }),
        'lixo que não é JSON',
        JSON.stringify({ k: 'valor-ruim', s: 'd', e: 1_000, v: { outro: 1 } }),
        JSON.stringify({ k: 'expirada', s: 'd', e: 0, v: { id: 'WA0' } }),
        JSON.stringify({ k: 'duvida', s: 'p', e: 1_000 }),
        '{"k":"cortada","s":"d","e":1000,"v":{"id"', // SIGKILL no meio da escrita
      ].join('\n'),
    );
    const store = makeStore();
    await store.load();
    expect(store.get('ok')).toEqual({ id: 'WA1' });
    expect(store.get('valor-ruim')).toBeUndefined();
    expect(store.get('expirada')).toBeUndefined();
    expect(store.inDoubtCount()).toBe(1);
    const files = await readdir(dir);
    expect(files.some((name) => name.startsWith('idempotency.jsonl.corrupt-'))).toBe(true);
    expect((await lines()).map((line) => line.k).sort()).toEqual(['duvida', 'ok']);
  });

  it('arquivo ilegível (diretório no lugar) só vai para o log', async () => {
    await mkdir(file);
    const store = makeStore();
    await expect(store.load()).resolves.toBeUndefined();
    expect(await store.run('k', async () => ({ id: 'WA' }))).toEqual({ value: { id: 'WA' }, replayed: false });
    await store.close();
  });

  it('limite de chaves e compactação mantêm o arquivo pequeno', async () => {
    const store = makeStore({ maxEntries: 10 });
    await store.load();
    for (let index = 0; index < 3_000; index += 1) {
      await store.run(`k${index}`, async (context) => {
        await context.beginSend();
        return { id: `WA${index}` };
      });
    }
    await store.close();
    // 3000 envios = 6000 linhas sem compactação; com ela, nunca mais que ~1000 + as chaves vivas.
    expect((await lines()).length).toBeLessThanOrEqual(1_010);
    const reloaded = makeStore({ maxEntries: 10 });
    await reloaded.load();
    expect(reloaded.get('k2999')).toEqual({ id: 'WA2999' });
    expect(reloaded.get('k0')).toBeUndefined();
    expect((await lines()).length).toBe(10);
  });

  it('deleteByPrefix tira as chaves da instância apagada também do disco', async () => {
    const store = makeStore();
    await store.load();
    await store.run('a\u0000k1', async () => ({ id: 'A' }));
    await store.run('b\u0000k1', async () => ({ id: 'B' }));
    store.deleteByPrefix('a\u0000');
    await store.close();
    expect((await lines()).map((line) => line.k)).toEqual(['b\u0000k1']);
  });
});

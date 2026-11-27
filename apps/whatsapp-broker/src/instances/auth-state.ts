import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from 'baileys';
import type { Logger } from 'pino';

/**
 * Estado de autenticação do Baileys em arquivos, no MESMO layout do `useMultiFileAuthState`
 * (`creds.json` + `<tipo>-<id>.json`), mas com gravação atômica: escreve num temporário e faz `rename`
 * (e `fsync` do creds.json). O original grava direto por cima e, se o processo morrer no meio, o JSON
 * corrompido é lido como "sem credenciais" — o número cai e precisa de um novo QR sem aviso.
 *
 * Continua sendo armazenamento em disco local: para várias réplicas ou alta disponibilidade, troque por
 * um store em banco (Postgres) implementando a mesma interface `AuthenticationState`.
 */

const fixFileName = (file: string): string => file.replace(/\//g, '__').replace(/:/g, '-');

/** Serializa operações por arquivo dentro deste processo (o mapa é limpo quando a fila esvazia). */
class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.tails.set(key, current);
    try {
      return await current;
    } finally {
      if (this.tails.get(key) === current) this.tails.delete(key);
    }
  }
}

export const writeFileAtomic = async (filePath: string, data: string, options: { fsync?: boolean } = {}): Promise<void> => {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const handle = await open(tmpPath, 'w', 0o600);
  try {
    await handle.writeFile(data, 'utf8');
    if (options.fsync) await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
};

export type FileAuthState = {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
};

export const useAtomicFileAuthState = async (folder: string, logger?: Logger): Promise<FileAuthState> => {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const lock = new KeyedLock();

  const filePathOf = (file: string) => path.join(folder, fixFileName(file));

  const readData = async (file: string): Promise<unknown> => {
    const filePath = filePathOf(file);
    return lock.run(filePath, async () => {
      let raw: string;
      try {
        raw = await readFile(filePath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      try {
        return JSON.parse(raw, BufferJSON.reviver) as unknown;
      } catch (error) {
        // Arquivo ilegível: guarda uma cópia para diagnóstico e segue como se não existisse.
        const quarantine = `${filePath}.corrupt-${Date.now()}`;
        await rename(filePath, quarantine).catch(() => undefined);
        logger?.error({ file: path.basename(filePath), quarantine, error }, 'arquivo de autenticação corrompido');
        return null;
      }
    });
  };

  const writeData = async (data: unknown, file: string, fsync = false): Promise<void> => {
    const filePath = filePathOf(file);
    await lock.run(filePath, () => writeFileAtomic(filePath, JSON.stringify(data, BufferJSON.replacer), { fsync }));
  };

  const removeData = async (file: string): Promise<void> => {
    const filePath = filePathOf(file);
    await lock.run(filePath, () => rm(filePath, { force: true }));
  };

  const creds = ((await readData('creds.json')) as AuthenticationCreds | null) ?? initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: Record<string, SignalDataTypeMap[T]> = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = (await readData(`${type}-${id}.json`)) as SignalDataTypeMap[T] | null;
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value as object) as unknown as SignalDataTypeMap[T];
              }
              if (value !== null && value !== undefined) data[id] = value;
            }),
          );
          return data;
        },
        set: async (data: SignalDataSet) => {
          const tasks: Promise<void>[] = [];
          for (const category of Object.keys(data) as (keyof SignalDataSet)[]) {
            const entries = data[category] ?? {};
            for (const id of Object.keys(entries)) {
              const value = entries[id];
              const file = `${category}-${id}.json`;
              tasks.push(value ? writeData(value, file) : removeData(file));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => writeData(creds, 'creds.json', true),
  };
};

/** Credenciais de um aparelho já pareado (QR lido ou código de pareamento concluído). */
export const isPaired = (creds: Partial<AuthenticationCreds> | null | undefined): boolean =>
  Boolean(creds && (creds.registered === true || (creds.me?.id && creds.account)));

/**
 * Impressão digital das credenciais: hash da chave PÚBLICA de identidade, gerada a cada `initAuthCreds` (novo
 * QR/código = novo valor; reconexões mantêm). Não expõe segredo. `null` sem a chave (credenciais incompletas).
 */
export const credsFingerprint = (creds: Partial<AuthenticationCreds> | null | undefined): string | null => {
  const publicKey = creds?.signedIdentityKey?.public;
  if (!(publicKey instanceof Uint8Array) || publicKey.length === 0) return null;
  return createHash('sha256').update(publicKey).digest('hex').slice(0, 32);
};

/** Lê só o creds.json, sem montar o estado (usado no boot para decidir o que iniciar automaticamente). */
export const readCredsFile = async (folder: string): Promise<Partial<AuthenticationCreds> | null> => {
  try {
    const raw = await readFile(path.join(folder, 'creds.json'), 'utf8');
    return JSON.parse(raw, BufferJSON.reviver) as Partial<AuthenticationCreds>;
  } catch {
    return null;
  }
};

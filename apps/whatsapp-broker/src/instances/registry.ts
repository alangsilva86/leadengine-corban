import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { HARD_STOPS, NEW_CHAT_CAP_STATUSES } from './account-signals.js';
import { writeFileAtomic } from './auth-state.js';

/** Último estado conhecido da conta (ver account-signals.ts). Inválido → descartado, sem perder a instância. */
const AccountStateSchema = z.object({
  restrictionActive: z.boolean().default(false),
  restrictionEndsAt: z.string().nullable().default(null),
  restrictionType: z.string().nullable().default(null),
  newChatCapStatus: z.enum(NEW_CHAT_CAP_STATUSES).nullable().default(null),
  newChatQuotaTotal: z.number().nullable().default(null),
  newChatQuotaUsed: z.number().nullable().default(null),
  newChatCycleEndsAt: z.string().nullable().default(null),
  banReasonCode: z.number().nullable().default(null),
  banEndsAt: z.string().nullable().default(null),
  hardStop: z.enum(HARD_STOPS).nullable().default(null),
  retryNotBefore: z.string().nullable().default(null),
});

export const InstanceMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  tenantId: z.string().min(1),
  webhookUrl: z.string().nullable().default(null),
  createdAt: z.string(),
  /** Primeira vez que esta instância chegou a `open` (zerado em logout/wipe; some com o delete). */
  firstConnectedAt: z.string().nullable().catch(null).optional(),
  /** credsFingerprint das credenciais que gravaram firstConnectedAt (outras credenciais = outro vínculo). */
  firstConnectedCredsId: z.string().nullable().catch(null).optional(),
  accountState: AccountStateSchema.optional().catch(undefined),
});

export type InstanceMeta = z.infer<typeof InstanceMetaSchema>;

/**
 * Nome de diretório seguro para o id escolhido pela API (pode ter espaço, acento, `/`, `@`):
 * base64url do id; ids muito longos viram hash para não estourar o limite de nome do sistema de arquivos.
 */
export const instanceDirName = (id: string): string => {
  const encoded = Buffer.from(id, 'utf8').toString('base64url');
  return encoded.length <= 200 ? encoded : `h-${createHash('sha256').update(id).digest('hex')}`;
};

/**
 * Registro persistente das instâncias: `<dataDir>/instances/<dir>/meta.json` e, ao lado,
 * `auth/` com o estado de autenticação do Baileys.
 */
export class InstanceRegistry {
  readonly instancesDir: string;

  constructor(dataDir: string) {
    this.instancesDir = path.join(dataDir, 'instances');
  }

  dirFor(id: string): string {
    return path.join(this.instancesDir, instanceDirName(id));
  }

  authDirFor(id: string): string {
    return path.join(this.dirFor(id), 'auth');
  }

  async load(onInvalid?: (dir: string, error: unknown) => void): Promise<InstanceMeta[]> {
    await mkdir(this.instancesDir, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.instancesDir, { withFileTypes: true });
    const metas: InstanceMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaPath = path.join(this.instancesDir, entry.name, 'meta.json');
      try {
        const raw = await readFile(metaPath, 'utf8');
        const meta = InstanceMetaSchema.parse(JSON.parse(raw));
        if (instanceDirName(meta.id) !== entry.name) {
          throw new Error(`meta.json pertence a outra instância (${meta.id})`);
        }
        metas.push(meta);
      } catch (error) {
        onInvalid?.(entry.name, error);
      }
    }
    return metas.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async save(meta: InstanceMeta): Promise<void> {
    const dir = this.dirFor(meta.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { fsync: true });
  }

  // maxRetries: uma escrita atrasada do socket antigo pode criar arquivo no meio do rm (ENOTEMPTY).
  async remove(id: string): Promise<void> {
    await rm(this.dirFor(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  async wipeAuth(id: string): Promise<void> {
    await rm(this.authDirFor(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

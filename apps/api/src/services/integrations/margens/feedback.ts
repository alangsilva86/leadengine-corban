import { randomBytes } from 'node:crypto';
import type { IntegrationFeedbackEvent, Prisma } from '@prisma/client';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import {
  INTEGRATION_CONTRACT_VERSION,
  MAX_FEEDBACK_PAGE,
  type LeadEngineFeedbackEvent,
  type LeadEngineFeedbackResponse,
  type LeadEngineFeedbackType,
} from './contract';
import { MARGENS_PROVIDER } from './credentials';

/**
 * Fila de retorno LeadEngine → Margens (contract.ts, "LeadEngine → Margens").
 *
 * Escrita: quem registra um fato grava uma linha com `seq` NULO, na mesma transação do fato quando há uma. Só
 * contatos com vínculo vindo do Margens geram linha, e o payload leva apenas o `data` do contrato (`vinculoIds`
 * incluído) — nunca nome, CPF ou telefone.
 *
 * Leitura (GET /feedback): sob um advisory lock por tenant, a leitura numera as linhas já CONFIRMADAS que ainda não
 * têm `seq` (max + 1, + 2…) e só então devolve a página. É isso que resolve o caso clássico do cursor por sequência:
 * se o número fosse atribuído no INSERT, uma transação que confirmasse depois de outra com número maior ficaria
 * atrás do cursor de quem já leu, e seria pulada para sempre. Aqui uma linha só ganha número depois de confirmada,
 * e sempre maior que todos os já entregues. Quem escreve nunca pega esse lock: emitir não espera ninguém.
 */

type FeedbackDataOf<T extends LeadEngineFeedbackType> = Extract<LeadEngineFeedbackEvent, { type: T }>['data'];

/** Um evento a emitir: o `data` do contrato sem `vinculoIds` (preenchido aqui, a partir do contato). */
export type FeedbackDraft = {
  [T in LeadEngineFeedbackType]: {
    type: T;
    data: Omit<FeedbackDataOf<T>, 'vinculoIds'>;
    /** Referência do fato de origem: o mesmo fato (tipo + ref) não entra duas vezes na fila. */
    ref?: string | null;
    occurredAt?: Date;
  };
}[LeadEngineFeedbackType];

type VinculoReader = Pick<Prisma.TransactionClient, 'contactVinculo'>;
type FeedbackWriter = Pick<Prisma.TransactionClient, 'integrationFeedbackEvent'>;
export type FeedbackClient = VinculoReader & FeedbackWriter;
type SavepointClient = FeedbackClient & Pick<Prisma.TransactionClient, '$executeRawUnsafe'>;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

let lastIdMs = 0;
let idCounter = 0;

/**
 * Id estável do evento: UUID versão 7 (RFC 9562) — os 48 bits iniciais são o relógio em ms e os 12 seguintes, um
 * contador do processo. Serve de desempate na numeração: eventos emitidos em sequência pelo mesmo processo (inclusive
 * no mesmo milissegundo, como `lead.stage_changed` + `deal.won`) saem na ordem em que foram emitidos.
 */
const nextFeedbackEventId = (): { id: string; at: Date } => {
  const now = Date.now();
  if (now > lastIdMs) {
    lastIdMs = now;
    idCounter = 0;
  } else if (idCounter < 0xfff) {
    idCounter += 1;
  } else {
    lastIdMs += 1;
    idCounter = 0;
  }
  const time = lastIdMs.toString(16).padStart(12, '0');
  const random = randomBytes(8);
  random[0] = ((random[0] ?? 0) & 0x3f) | 0x80;
  const tail = random.toString('hex');
  const id = `${time.slice(0, 8)}-${time.slice(8)}-7${idCounter.toString(16).padStart(3, '0')}-${tail.slice(0, 4)}-${tail.slice(4)}`;
  return { id, at: new Date(lastIdMs) };
};

/** Ids dos vínculos do contato NO MARGENS (`externalId`), em ordem estável. Vazio = contato fora da integração. */
export const loadMargensVinculoIds = async (client: VinculoReader, tenantId: string, contactId: string): Promise<string[]> => {
  const rows = await client.contactVinculo.findMany({
    where: { tenantId, contactId, source: MARGENS_PROVIDER },
    select: { externalId: true },
  });
  return [...new Set((rows ?? []).map((row) => row.externalId))].sort();
};

/**
 * Grava os eventos (lança em caso de erro). `createMany` com `skipDuplicates` = ON CONFLICT DO NOTHING: reemitir o
 * mesmo fato (tipo + ref) não duplica e não aborta a transação do chamador.
 */
export const insertFeedbackEvents = async (
  client: FeedbackWriter,
  {
    tenantId,
    contactId,
    vinculoIds,
    drafts,
    now = new Date(),
  }: { tenantId: string; contactId: string | null; vinculoIds: readonly string[]; drafts: readonly FeedbackDraft[]; now?: Date }
): Promise<number> => {
  if (vinculoIds.length === 0 || drafts.length === 0) {
    return 0;
  }
  const result = await client.integrationFeedbackEvent.createMany({
    data: drafts.map((draft) => {
      const { id, at } = nextFeedbackEventId();
      return {
        id,
        tenantId,
        provider: MARGENS_PROVIDER,
        type: draft.type,
        payload: { ...draft.data, vinculoIds: [...vinculoIds] } as Prisma.InputJsonValue,
        contactId,
        ref: draft.ref ?? null,
        occurredAt: draft.occurredAt ?? now,
        // Mesmo relógio do id: a leitura numera por (createdAt, id).
        createdAt: at,
      };
    }),
    skipDuplicates: true,
  });
  return result.count;
};

type EmitInput = {
  tenantId: string;
  contactId: string;
  drafts: readonly FeedbackDraft[];
  now?: Date;
  /**
   * Fato de UM vínculo (simulação, proposta): os ids NO MARGENS a que ele se aplica. Ausente = fato do contato, que
   * vale para todos os vínculos dele (lidos aqui).
   */
  vinculoIds?: readonly string[];
};

const logEmitFailure = (input: EmitInput, error: unknown, extra: Record<string, unknown> = {}): void => {
  logger.error('integrations.margens.feedback.emit_failed', {
    alert: true,
    impact: 'o Margens não vai receber este retorno',
    tenantId: input.tenantId,
    contactId: input.contactId,
    types: input.drafts.map((draft) => draft.type),
    error: errorMessage(error),
    ...extra,
  });
};

/**
 * Emissão fora de transação. NUNCA lança: falha ao gravar é registrada e o fluxo principal (envio, inbound) segue.
 * Contato sem vínculo do Margens não gera nada (uma leitura indexada e sai).
 */
export const emitContactFeedback = async (input: EmitInput, client: FeedbackClient = prisma): Promise<number> => {
  try {
    const vinculoIds = await loadMargensVinculoIds(client, input.tenantId, input.contactId);
    return await insertFeedbackEvents(client, { ...input, vinculoIds });
  } catch (error) {
    logEmitFailure(input, error);
    return 0;
  }
};

const SAVEPOINT = 'margens_feedback';

/**
 * Emissão DENTRO da transação do fato (mudança de etapa…): o evento só existe se o fato for confirmado. Também não
 * lança — e, como no PostgreSQL um comando com erro condena a transação inteira, a gravação roda atrás de um
 * SAVEPOINT: se falhar, só ela é desfeita e a transação do chamador continua válida.
 */
export const emitContactFeedbackInTransaction = async (tx: SavepointClient, input: EmitInput): Promise<number> => {
  let savepoint = false;
  try {
    const vinculoIds = input.vinculoIds ?? (await loadMargensVinculoIds(tx, input.tenantId, input.contactId));
    if (vinculoIds.length === 0 || input.drafts.length === 0) {
      return 0;
    }
    await tx.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
    savepoint = true;
    const count = await insertFeedbackEvents(tx, { ...input, vinculoIds });
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return count;
  } catch (error) {
    logEmitFailure(input, error, { inTransaction: true });
    if (savepoint) {
      try {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      } catch (rollbackError) {
        logger.error('integrations.margens.feedback.savepoint_rollback_failed', {
          alert: true,
          tenantId: input.tenantId,
          error: errorMessage(rollbackError),
        });
      }
    }
    return 0;
  }
};

/* ------------------------------------------------------------------------------------------------
 * Leitura (GET /api/integrations/margens/feedback)
 * ---------------------------------------------------------------------------------------------- */

export type FeedbackQuery = { after: bigint | null; limit: number };

const CURSOR_PATTERN = /^\d{1,18}$/;
const LIMIT_PATTERN = /^\d{1,3}$/;

/** `after` = seq em texto (ausente = desde o início); `limit` = 1..200 (ausente = 200). `null` = parâmetro inválido. */
export const parseFeedbackQuery = (query: Record<string, unknown>): FeedbackQuery | null => {
  const { after, limit } = query;
  if (after !== undefined && (typeof after !== 'string' || !CURSOR_PATTERN.test(after))) {
    return null;
  }
  if (limit !== undefined && (typeof limit !== 'string' || !LIMIT_PATTERN.test(limit))) {
    return null;
  }
  const size = limit === undefined ? MAX_FEEDBACK_PAGE : Number(limit);
  if (size < 1 || size > MAX_FEEDBACK_PAGE) {
    return null;
  }
  return { after: after === undefined ? null : BigInt(after), limit: size };
};

const feedbackLockKey = (tenantId: string): string => `integrations:margens:feedback:${tenantId}`;

const toContractEvent = (row: IntegrationFeedbackEvent): LeadEngineFeedbackEvent =>
  ({
    id: row.id,
    type: row.type,
    version: INTEGRATION_CONTRACT_VERSION,
    occurredAt: row.occurredAt.toISOString(),
    seq: (row.seq as bigint).toString(),
    data: row.payload,
  }) as unknown as LeadEngineFeedbackEvent;

const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const;

/**
 * Uma página da fila do tenant, em ordem crescente de `seq`. Numera, sob o lock do tenant, só o que falta para
 * completar a página (até `limit + 1` linhas, para saber se há mais): numa busca sem novidades são duas leituras.
 */
export const readFeedbackPage = async (tenantId: string, { after, limit }: FeedbackQuery): Promise<LeadEngineFeedbackResponse> => {
  const cursor = after ?? 0n;
  const scope = { tenantId, provider: MARGENS_PROVIDER } as const;

  const rows = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${feedbackLockKey(tenantId)}))) AS l`;
    const readPage = () =>
      tx.integrationFeedbackEvent.findMany({ where: { ...scope, seq: { gt: cursor } }, orderBy: { seq: 'asc' }, take: limit + 1 });

    const page = await readPage();
    const missing = limit + 1 - page.length;
    if (missing <= 0) {
      return page;
    }
    // Só enxerga linhas confirmadas (READ COMMITTED): a que ainda está em transação fica para a próxima busca e
    // recebe, então, um número maior que todos os desta página.
    const pending = await tx.integrationFeedbackEvent.findMany({
      where: { ...scope, seq: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: missing,
      select: { id: true },
    });
    if (pending.length === 0) {
      return page;
    }
    const top = await tx.integrationFeedbackEvent.aggregate({ where: scope, _max: { seq: true } });
    let next = top._max.seq ?? 0n;
    for (const row of pending) {
      next += 1n;
      await tx.integrationFeedbackEvent.updateMany({ where: { id: row.id, ...scope, seq: null }, data: { seq: next } });
    }
    return readPage();
  }, TRANSACTION_OPTIONS);

  const events = rows.slice(0, limit).map(toContractEvent);
  const last = events.at(-1);
  return {
    events,
    nextCursor: last ? last.seq : cursor.toString(),
    hasMore: rows.length > limit,
  };
};

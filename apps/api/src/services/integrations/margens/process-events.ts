import type { Prisma } from '@prisma/client';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { applyHandoff, type ApplyOutcome, type EventContext } from './apply-handoff';
import { applySuppressed } from './apply-suppressed';
import { applyContactsUpdated, applyMarginUpdated } from './apply-updates';
import type { MargensEventRejectionCode, MargensEventResult } from './contract';
import { MARGENS_PROVIDER } from './credentials';
import {
  EnvelopeSchema,
  EVENT_DATA_SCHEMAS,
  isMargensEventType,
  isSupportedVersion,
  type ParsedMargensEvent,
} from './schemas';

type Tx = Prisma.TransactionClient;

/**
 * Aplicação dos eventos do Margens (POST /api/integrations/margens/events).
 *
 *   * Um resultado por evento, na mesma ordem. Os eventos são aplicados em sequência (um `handoff` e o
 *     `margin_updated` do mesmo vínculo podem vir no mesmo lote).
 *   * Cada evento roda na SUA transação: payload ruim é `rejected` e não afeta os outros; erro inesperado desfaz só
 *     aquele evento.
 *   * Idempotência por `id`: o marcador em processed_integration_events é gravado na mesma transação que aplica o
 *     evento (ou os dois ficam, ou nenhum). A chave inclui o tenant — o mesmo id vindo por outra credencial/tenant é
 *     outro evento.
 *   * Dentro da transação há um advisory lock por tenant: dois encaminhamentos simultâneos da mesma pessoa não criam
 *     dois contatos.
 *
 * `applied`, `duplicate` e `rejected` são finais para o emissor. Erro inesperado ao aplicar UM evento (banco
 * indisponível, etc.) NÃO vira `rejected` nem derruba o lote: o resultado daquele evento sai `retry` (e ele entra em
 * `failures`, para o log) e o Margens reenvia só ele, mais tarde. Os demais seguem com o próprio resultado.
 */

export const MARGENS_EVENT_SOURCE = MARGENS_PROVIDER;

export const processedEventKey = (tenantId: string, eventId: string): string => `${MARGENS_EVENT_SOURCE}:${tenantId}:${eventId}`;

const lockKey = (tenantId: string): string => `integrations:margens:${tenantId}`;

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

const rejected = (id: string, code: MargensEventRejectionCode): MargensEventResult => ({ id, status: 'rejected', code });

const readId = (raw: unknown): string =>
  raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? ((raw as { id: string }).id).slice(0, 200) : '';

type Parsed = { ok: true; event: ParsedMargensEvent } | { ok: false; result: MargensEventResult };

/** Valida o envelope e o `data` do tipo. Não toca no banco. */
export const parseMargensEvent = (raw: unknown): Parsed => {
  const id = readId(raw);
  const version = raw && typeof raw === 'object' ? (raw as { version?: unknown }).version : undefined;
  // Versão primeiro: um evento de outra versão pode ter outro formato, e o código certo é UNSUPPORTED_VERSION.
  if (typeof version === 'number' && !isSupportedVersion(version)) {
    return { ok: false, result: rejected(id, 'UNSUPPORTED_VERSION') };
  }
  const envelope = EnvelopeSchema.safeParse(raw);
  if (!envelope.success || !isMargensEventType(envelope.data.type)) {
    return { ok: false, result: rejected(id, 'INVALID_PAYLOAD') };
  }
  const { type, occurredAt } = envelope.data;
  const data = EVENT_DATA_SCHEMAS[type].safeParse(envelope.data.data);
  if (!data.success) {
    return { ok: false, result: rejected(envelope.data.id, 'INVALID_PAYLOAD') };
  }
  // Contato individual ilegível (telefone fora do E.164, e-mail malformado…) já foi descartado pelo schema: não
  // rejeita o encaminhamento nem a atualização de contato. Em `vinculo.suppressed` o telefone ruim vira aviso.
  const event = { id: envelope.data.id, type, occurredAt, data: data.data } as ParsedMargensEvent;
  return { ok: true, event };
};

const applyEvent = (tx: Tx, ctx: EventContext, event: ParsedMargensEvent): Promise<ApplyOutcome> => {
  switch (event.type) {
    case 'vinculo.handoff':
      return applyHandoff(tx, ctx, event.data);
    case 'vinculo.margin_updated':
      return applyMarginUpdated(tx, ctx, event.data);
    case 'vinculo.contacts_updated':
      return applyContactsUpdated(tx, ctx, event.data);
    case 'vinculo.suppressed':
      return applySuppressed(tx, ctx, event.data);
  }
};

const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const;

const processOne = async (tenantId: string, raw: unknown, now: Date): Promise<MargensEventResult> => {
  const parsed = parseMargensEvent(raw);
  if (!parsed.ok) {
    return parsed.result;
  }
  const { event } = parsed;
  const key = processedEventKey(tenantId, event.id);

  if (await prisma.processedIntegrationEvent.findUnique({ where: { id: key }, select: { id: true } })) {
    return { id: event.id, status: 'duplicate' };
  }

  try {
    return await prisma.$transaction(async (tx): Promise<MargensEventResult> => {
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${lockKey(tenantId)}))) AS l`;
      // De novo, já com o lock: outra requisição pode ter aplicado o mesmo evento enquanto esta esperava.
      if (await tx.processedIntegrationEvent.findUnique({ where: { id: key }, select: { id: true } })) {
        return { id: event.id, status: 'duplicate' };
      }
      const outcome = await applyEvent(tx, { tenantId, eventId: event.id, occurredAt: event.occurredAt, now }, event);
      if (outcome.status === 'rejected') {
        // Rejeição acontece antes de qualquer escrita; nada a desfazer e nada a marcar (o reenvio é rejeitado de novo).
        return rejected(event.id, outcome.code);
      }
      await tx.processedIntegrationEvent.create({
        data: {
          id: key,
          source: MARGENS_EVENT_SOURCE,
          cursor: event.type,
          // Sem dado pessoal: só ids internos e contadores.
          payload: { tenantId, eventId: event.id, appliedAt: now.toISOString(), warnings: outcome.warnings, ...outcome.summary } as Prisma.InputJsonValue,
        },
      });
      return { id: event.id, status: 'applied', ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}) };
    }, TRANSACTION_OPTIONS);
  } catch (error) {
    if (isUniqueViolation(error) && (await prisma.processedIntegrationEvent.findUnique({ where: { id: key }, select: { id: true } }))) {
      return { id: event.id, status: 'duplicate' };
    }
    throw error;
  }
};

const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;

/** O que pode ir para o log de um erro inesperado: classe do erro e código (ex.: P2002, 40001). Nunca a mensagem. */
export const describeUnexpectedError = (error: unknown): { errorName: string; code: string | null } => {
  const name = error instanceof Error ? error.name : typeof error;
  const rawCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  const code = typeof rawCode === 'string' && ERROR_CODE_PATTERN.test(rawCode) ? rawCode : typeof rawCode === 'number' ? String(rawCode) : null;
  return { errorName: ERROR_CODE_PATTERN.test(name) ? name : 'Error', code };
};

export type ProcessEventsResult = {
  /** Um por evento, na ordem recebida. Erro inesperado naquele evento = `retry` (ver `failures`). */
  results: MargensEventResult[];
  /** Eventos que falharam por erro inesperado (não são finais: o emissor reenvia só eles). */
  failures: { index: number; id: string }[];
};

export const processMargensEvents = async (
  tenantId: string,
  rawEvents: readonly unknown[],
  { now = new Date() }: { now?: Date } = {}
): Promise<ProcessEventsResult> => {
  const results: ProcessEventsResult['results'] = [];
  const failures: ProcessEventsResult['failures'] = [];
  for (const [index, raw] of rawEvents.entries()) {
    try {
      results.push(await processOne(tenantId, raw, now));
    } catch (error) {
      const id = readId(raw);
      failures.push({ index, id });
      results.push({ id, status: 'retry' });
      // Só o nome e o código do erro: a mensagem de um erro de validação do Prisma reproduz os dados da escrita que
      // falhou (nome, telefone, e-mail) e não pode ir para o log.
      logger.error('integrations.margens.event.failed', {
        alert: true,
        tenantId,
        eventId: id,
        index,
        ...describeUnexpectedError(error),
      });
    }
  }
  return { results, failures };
};

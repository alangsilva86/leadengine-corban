import type { OutreachEventType, Prisma } from '@prisma/client';

import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';

export type OutreachEventInput = {
  tenantId: string;
  type: OutreachEventType;
  contactId?: string | null;
  instanceId?: string | null;
  messageId?: string | null;
  code?: string | null;
  details?: Record<string, unknown>;
};

type OutreachEventWriter = Pick<Prisma.TransactionClient, 'outreachEvent'>;

const toCreateData = (input: OutreachEventInput): Prisma.OutreachEventUncheckedCreateInput => ({
  tenantId: input.tenantId,
  type: input.type,
  contactId: input.contactId ?? null,
  instanceId: input.instanceId ?? null,
  messageId: input.messageId ?? null,
  code: input.code ?? null,
  details: (input.details ?? {}) as Prisma.InputJsonValue,
});

/** Grava um evento de auditoria; falhas são registradas em log e NUNCA interrompem o envio. */
export const recordOutreachEvent = async (
  input: OutreachEventInput,
  client: OutreachEventWriter = prisma
): Promise<void> => {
  try {
    await client.outreachEvent.create({ data: toCreateData(input) });
  } catch (error) {
    logger.error('outreach.event.record_failed', {
      tenantId: input.tenantId,
      type: input.type,
      code: input.code ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/** Versão transacional (lança): usada quando o evento faz parte de uma mudança de estado atômica. */
export const createOutreachEvents = async (
  client: OutreachEventWriter,
  inputs: readonly OutreachEventInput[]
): Promise<void> => {
  for (const input of inputs) {
    await client.outreachEvent.create({ data: toCreateData(input) });
  }
};

/**
 * Para eventos de que o orçamento e a frequência dependem (FIRST_CONTACT_SENT / REENGAGEMENT_SENT): tenta de novo
 * uma vez e, se ainda falhar, registra em nível error com contexto de alerta. Não lança: a mensagem já saiu.
 */
export const recordOutreachEventWithRetry = async (
  input: OutreachEventInput,
  { attempts = 2, delayMs = 250, client = prisma as OutreachEventWriter }: { attempts?: number; delayMs?: number; client?: OutreachEventWriter } = {}
): Promise<boolean> => {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await client.outreachEvent.create({ data: toCreateData(input) });
      return true;
    } catch (error) {
      lastError = error;
      if (attempt < attempts && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  logger.error('outreach.send_event.lost', {
    alert: true,
    impact: 'orçamento diário e frequência por contato vão subcontar este envio',
    tenantId: input.tenantId,
    type: input.type,
    instanceId: input.instanceId ?? null,
    contactId: input.contactId ?? null,
    messageId: input.messageId ?? null,
    attempts,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });
  return false;
};

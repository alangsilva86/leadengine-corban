import type { Prisma } from '@prisma/client';

import { prisma } from '../../../../lib/prisma';
import type { ExplodedMetaWebhookEvent } from './events';

/** Lotes de inserção: a Meta manda até 1000 eventos por POST. */
const INSERT_CHUNK = 500;

/**
 * Grava os eventos na caixa de entrada durável. Reenvios (mesmo `eventKey`) são descartados pelo banco. Devolve quantas
 * linhas novas entraram. O processamento é do worker — nunca aqui (a Meta quer 200 rápido).
 */
export const enqueueMetaWebhookEvents = async (events: ExplodedMetaWebhookEvent[]): Promise<number> => {
  let inserted = 0;
  for (let index = 0; index < events.length; index += INSERT_CHUNK) {
    const chunk = events.slice(index, index + INSERT_CHUNK);
    const result = await prisma.metaWebhookEvent.createMany({
      data: chunk.map((event) => ({
        eventKey: event.eventKey,
        object: event.object,
        field: event.field,
        assetId: event.assetId,
        occurredAt: event.occurredAt,
        payload: event.payload as unknown as Prisma.InputJsonValue,
      })),
      skipDuplicates: true,
    });
    inserted += result.count;
  }
  return inserted;
};

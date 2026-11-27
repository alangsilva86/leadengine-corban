import { logger } from '../../../../config/logger';
import { whatsappWebhookEventsCounter } from '../../../../lib/metrics';
import {
  applyInstanceStateSignal,
  parseBrokerInstanceSignal,
} from '../../../../services/outreach/instance-state';
import { asRecord } from '../../utils/webhook-parsers';

/**
 * WHATSAPP_INSTANCE_STATE `{ event, instanceId, tenantId, payload:{ restrictionActive, …, lastError, status, connected } }`:
 * grava em whatsapp_instances.metadata.outreach e registra RESTRICTION_DETECTED / RESTRICTION_CLEARED / CAP_WARNING.
 * O tenant e a instância vêm SEMPRE do mapeamento instância → tenant resolvido pelo controller.
 */
export const processInstanceStateEvent = async (
  eventRecord: Record<string, unknown>,
  context: { requestId: string; tenantId: string; instanceId: string }
): Promise<{ ok: boolean; ignored?: boolean }> => {
  const payload = asRecord(eventRecord.payload) ?? asRecord(asRecord(eventRecord.body)?.payload);
  const signal = parseBrokerInstanceSignal(payload);
  if (!signal) {
    whatsappWebhookEventsCounter.inc({
      origin: 'webhook',
      tenantId: context.tenantId,
      instanceId: context.instanceId,
      result: 'ignored',
      reason: 'instance_state_empty',
    });
    return { ok: true, ignored: true };
  }

  try {
    const applied = await applyInstanceStateSignal({
      tenantId: context.tenantId,
      instanceId: context.instanceId,
      signal,
      source: 'webhook',
    });
    whatsappWebhookEventsCounter.inc({
      origin: 'webhook',
      tenantId: context.tenantId,
      instanceId: context.instanceId,
      result: applied ? 'accepted' : 'ignored',
      reason: applied ? 'instance_state_applied' : 'instance_state_not_found',
    });
    if (applied && applied.events.length > 0) {
      logger.warn('whatsapp.instance_state.transition', {
        requestId: context.requestId,
        tenantId: context.tenantId,
        instanceId: context.instanceId,
        events: applied.events.map((event) => `${event.type}:${event.code ?? ''}`),
      });
    }
    return { ok: true };
  } catch (error) {
    whatsappWebhookEventsCounter.inc({
      origin: 'webhook',
      tenantId: context.tenantId,
      instanceId: context.instanceId,
      result: 'failed',
      reason: 'instance_state_error',
    });
    logger.error('whatsapp.instance_state.failed', {
      requestId: context.requestId,
      tenantId: context.tenantId,
      instanceId: context.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false };
  }
};

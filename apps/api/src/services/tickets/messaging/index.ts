import { createWhatsAppSendModule, rateKeyForInstance, resolveInstanceRateLimit, getDefaultQueueIdForTenant } from '../whatsapp-send';
import { sendMessage, emitMessageUpdatedEvents } from './send-message';
import { resolveWhatsAppInstanceId, normalizeBrokerStatus } from '../shared/whatsapp';
import { createTicket } from '../mutations/lifecycle';
import { OPEN_STATUSES } from '../constants';
import { assertWhatsAppSendAllowed } from '../whatsapp-policy';

const whatsappSendModule = createWhatsAppSendModule({
  sendMessage,
  resolveWhatsAppInstanceId,
  createTicket,
  openStatuses: OPEN_STATUSES,
  assertProspectiveSendAllowed: (input) =>
    assertWhatsAppSendAllowed({ ...input, ticketId: null, phase: 'precheck' }),
});

export const sendOnTicket = whatsappSendModule.sendOnTicket;
export const sendToContact = whatsappSendModule.sendToContact;
export const sendAdHoc = whatsappSendModule.sendAdHoc;

export { sendMessage, emitMessageUpdatedEvents } from './send-message';
// normalizeBrokerStatus vive em shared/whatsapp; reexportá-lo de './send-message' resultava em undefined.
export { normalizeBrokerStatus };
export { rateKeyForInstance, resolveInstanceRateLimit, getDefaultQueueIdForTenant };
export type { WhatsAppTransportDependencies } from '../whatsapp-send';

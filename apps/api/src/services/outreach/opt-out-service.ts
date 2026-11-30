import { logger } from '../../config/logger';
import { revokeActiveConsents } from './consent';
import { recordOutreachEvent } from './events';
import { matchOptOut } from './opt-out';
import { loadOutreachSettings, type OutreachSettings } from './settings';
import { addSuppression } from './suppression';
import { emitContactOptedOut } from '../integrations/margens/feedback-emitters';

/**
 * Opt-out recebido (pipeline inbound, ANTES da resposta automática da IA, que é pulada quando casa):
 *   1. supressão OPT_OUT do telefone (todo o tenant, todas as instâncias) + OPT_OUT_RECEIVED;
 *   2. revogação dos consentimentos ativos do contato (LGPD art. 8º, § 5º);
 *   3. UMA confirmação no mesmo ticket/instância. Idempotente: se a supressão já existia, nada é reenviado.
 */

export type OptOutSendMessage = (
  tenantId: string,
  userId: string | undefined,
  input: {
    ticketId: string;
    direction: 'OUTBOUND';
    content: string;
    instanceId?: string;
    idempotencyKey?: string;
    metadata?: Record<string, unknown>;
  },
  dependencies: { outreachPurpose: 'OPT_OUT_CONFIRMATION' }
) => Promise<unknown>;

export type InboundOptOutResult =
  | { matched: false }
  | { matched: true; keyword: string; suppressionCreated: boolean; confirmationSent: boolean };

export const handleInboundOptOut = async ({
  tenantId,
  ticketId,
  contactId,
  instanceId,
  phone,
  messageId,
  text,
  sendMessage,
  loadSettings = loadOutreachSettings,
  now = new Date(),
}: {
  tenantId: string;
  ticketId: string;
  contactId: string;
  instanceId: string | null;
  phone: string | null;
  messageId: string;
  text: string | null | undefined;
  sendMessage: OptOutSendMessage;
  loadSettings?: (tenantId: string) => Promise<OutreachSettings>;
  now?: Date;
}): Promise<InboundOptOutResult> => {
  const match = matchOptOut(text);
  if (!match.matched) {
    return { matched: false };
  }

  const suppression = phone
    ? await addSuppression({
        tenantId,
        phone,
        reason: 'OPT_OUT',
        source: `inbound:${match.keyword}`,
        contactId,
        instanceId,
      })
    : null;
  const created = suppression?.created ?? false;

  await recordOutreachEvent({
    tenantId,
    type: 'OPT_OUT_RECEIVED',
    code: match.rule.toUpperCase(),
    contactId,
    instanceId,
    messageId,
    details: {
      keyword: match.keyword,
      suppressionId: suppression?.entry.id ?? null,
      newSuppression: created,
      ...(phone ? {} : { phoneMissing: true }),
    },
  });

  // Retorno para o Margens: pedido de saída NOVO recebido aqui. Supressão que já existia (inclusive a que veio do
  // próprio Margens) não gera evento — sem eco e sem repetir a cada "SAIR". Não lança.
  if (created || !phone) {
    await emitContactOptedOut({
      tenantId,
      reason: 'OPT_OUT',
      contactId,
      phone,
      ref: suppression ? `suppression:${suppression.entry.id}` : `message:${messageId}`,
    });
  }

  // Revoga sempre (mesmo com OPT_OUT já existente): um consentimento registrado depois do opt-out anterior sem a
  // reversão explícita não pode sobreviver a um novo pedido de saída.
  try {
    await revokeActiveConsents(tenantId, contactId, now);
  } catch (error) {
    logger.error('outreach.opt_out.revoke_consents_failed', {
      tenantId,
      contactId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (!created || !suppression) {
    return { matched: true, keyword: match.keyword, suppressionCreated: false, confirmationSent: false };
  }

  let confirmationSent = false;
  try {
    const settings = await loadSettings(tenantId);
    await sendMessage(
      tenantId,
      undefined,
      {
        ticketId,
        direction: 'OUTBOUND',
        content: settings.optOutConfirmation,
        ...(instanceId ? { instanceId } : {}),
        idempotencyKey: `outreach-optout:${suppression.entry.id}`,
        metadata: { outreach: { kind: 'OPT_OUT_CONFIRMATION', suppressionId: suppression.entry.id } },
      },
      { outreachPurpose: 'OPT_OUT_CONFIRMATION' }
    );
    confirmationSent = true;
  } catch (error) {
    logger.warn('outreach.opt_out.confirmation_failed', {
      tenantId,
      ticketId,
      contactId,
      error: error instanceof Error ? error.message : String(error),
      code: (error as { code?: unknown })?.code ?? null,
    });
  }

  return { matched: true, keyword: match.keyword, suppressionCreated: true, confirmationSent };
};

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { expireVinculoContacts, hasValidContacts } from './contact-channels';
import { MARGENS_PROVIDER } from './credentials';
import { parseVinculoMetadata, toMetadataJson } from './provenance';

/**
 * Vencimento do contato vindo do Margens (`ContactsSnapshot.expiresAt` → `contact_vinculos.contactsExpiresAt`).
 *
 * O contrato manda o LeadEngine aplicar o vencimento POR CONTA PRÓPRIA, sem esperar um aviso: depois da data,
 * telefone e e-mail que vieram do Margens e nunca tiveram conversa deixam de ser usados para contato ativo e são
 * removidos. Quem aplica:
 *
 *   1. a política de envio (services/outreach/policy.ts), antes de qualquer mensagem iniciada pela empresa: se o
 *      contato tem vínculo vencido, o vencimento é aplicado ali mesmo e, se o telefone principal saiu, o envio é
 *      recusado (CONTACT_DATA_EXPIRED). É a garantia: nada sai para um telefone vencido, com ou sem a rotina abaixo;
 *   2. a rotina periódica (`startContactExpiryWorker`, ligada em server.ts junto com a fila de entrada do WhatsApp),
 *      que varre os vínculos vencidos de todos os tenants para que o dado não fique guardado além do prazo.
 *
 * A remoção em si é a mesma do `vinculo.contacts_updated` com `contacts: null` (contact-channels.ts →
 * expireVinculoContacts): telefone com conversa fica; o que outro vínculo vigente do contato fornece fica. Cada
 * vínculo é aplicado na SUA transação, sob o mesmo advisory lock por tenant da ingestão de eventos, e a condição é
 * conferida de novo lá dentro — duas instâncias da API (ou a rotina e um envio) não aplicam duas vezes.
 */

/** Mesma chave de process-events.ts: vencimento e ingestão do mesmo tenant não se atropelam. */
const lockKey = (tenantId: string): string => `integrations:margens:${tenantId}`;

const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const;

export type ContactExpiryResult = {
  /** Vínculos cujo vencimento foi aplicado agora. */
  vinculos: number;
  removedPhones: number;
  keptPhones: number;
  removedEmails: number;
  /** Contatos cujo telefone principal foi removido. */
  contactsWithPrimaryRemoved: string[];
};

const emptyResult = (): ContactExpiryResult => ({ vinculos: 0, removedPhones: 0, keptPhones: 0, removedEmails: 0, contactsWithPrimaryRemoved: [] });

type DueVinculo = { id: string; tenantId: string; contactId: string };

const applyOne = async (due: DueVinculo, now: Date, result: ContactExpiryResult): Promise<void> => {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${lockKey(due.tenantId)}))) AS l`;
    // De novo, já com o lock: um evento do Margens pode ter renovado o contato (ou outro processo, aplicado).
    const vinculo = await tx.contactVinculo.findFirst({ where: { id: due.id, tenantId: due.tenantId } });
    if (!vinculo || vinculo.contactsExpiredAt || !vinculo.contactsExpiresAt || vinculo.contactsExpiresAt.getTime() > now.getTime()) {
      return;
    }
    const contact = await tx.contact.findFirst({
      where: { id: vinculo.contactId, tenantId: due.tenantId },
      select: { id: true, primaryPhone: true, primaryEmail: true, deceasedAt: true },
    });
    if (!contact) {
      return;
    }
    const siblings = await tx.contactVinculo.findMany({
      where: { tenantId: due.tenantId, contactId: contact.id },
      select: { id: true, metadata: true, contactsExpiredAt: true, contactsExpiresAt: true },
    });
    const expired = await expireVinculoContacts(tx, {
      tenantId: due.tenantId,
      contact,
      metadata: parseVinculoMetadata(vinculo.metadata),
      // Só conta como "ainda fornecido" o que vem de um vínculo cujo contato NÃO venceu (nem pelo prazo).
      siblingMetadata: (siblings ?? []).filter((row) => row.id !== vinculo.id && hasValidContacts(row, now)).map((row) => row.metadata),
      eventId: `expiry:${vinculo.id}`,
      at: now,
    });
    await tx.contactVinculo.update({
      where: { id: vinculo.id },
      data: { contactsExpiredAt: now, metadata: toMetadataJson(expired.metadata) },
    });
    result.vinculos += 1;
    result.removedPhones += expired.removedPhones;
    result.keptPhones += expired.keptPhones;
    result.removedEmails += expired.removedEmails;
    if (expired.primaryPhoneRemoved) result.contactsWithPrimaryRemoved.push(contact.id);
  }, TRANSACTION_OPTIONS);
};

/**
 * Aplica o vencimento dos vínculos cujo prazo já passou. Sem `tenantId`/`contactId` varre todos (rotina periódica),
 * do vencimento mais antigo para o mais novo, até `limit` vínculos por chamada. Erro em um vínculo é registrado e
 * não impede os demais (ele volta na próxima rodada).
 */
export const applyDueContactExpirations = async ({
  tenantId,
  contactId,
  now = new Date(),
  limit = 100,
}: {
  tenantId?: string;
  contactId?: string;
  now?: Date;
  limit?: number;
} = {}): Promise<ContactExpiryResult> => {
  const result = emptyResult();
  const due = await prisma.contactVinculo.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(contactId ? { contactId } : {}),
      source: MARGENS_PROVIDER,
      contactsExpiredAt: null,
      contactsExpiresAt: { lte: now },
    },
    orderBy: { contactsExpiresAt: 'asc' },
    take: limit,
    select: { id: true, tenantId: true, contactId: true },
  });
  for (const vinculo of due ?? []) {
    try {
      await applyOne(vinculo, now, result);
    } catch (error) {
      // Só ids e o nome do erro: a mensagem de um erro do banco pode reproduzir dados do contato.
      logger.error('integrations.margens.contact_expiry.failed', {
        alert: true,
        tenantId: vinculo.tenantId,
        vinculoId: vinculo.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      if (contactId) throw error;
    }
  }
  return result;
};

/**
 * Para a política de envio: aplica o vencimento pendente DESTE contato (uma leitura indexada quando não há nada
 * vencido) e diz se o telefone principal dele foi removido agora.
 */
export const expireContactChannelsIfDue = async ({
  tenantId,
  contactId,
  now,
}: {
  tenantId: string;
  contactId: string;
  now: Date;
}): Promise<{ applied: boolean; primaryPhoneRemoved: boolean }> => {
  const result = await applyDueContactExpirations({ tenantId, contactId, now });
  return { applied: result.vinculos > 0, primaryPhoneRemoved: result.contactsWithPrimaryRemoved.includes(contactId) };
};

const DEFAULT_INTERVAL_MS = 15 * 60_000;
const MIN_INTERVAL_MS = 60_000;

const readIntervalMs = (): number => {
  const value = Number(process.env.MARGENS_CONTACT_EXPIRY_INTERVAL_MS);
  return Number.isFinite(value) && value >= MIN_INTERVAL_MS ? value : DEFAULT_INTERVAL_MS;
};

/**
 * Rotina periódica do vencimento, no padrão da fila de entrada do WhatsApp (features/whatsapp-inbound/services/
 * inbound-queue.ts → startInboundWebhookWorker): um `setInterval` no processo da API, sem sobreposição de rodadas,
 * que não segura o encerramento do processo. Devolve a função que para a rotina. Intervalo padrão de 15 minutos
 * (`MARGENS_CONTACT_EXPIRY_INTERVAL_MS`, mínimo 1 minuto).
 */
export const startContactExpiryWorker = (intervalMs: number = readIntervalMs()): (() => void) => {
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    void applyDueContactExpirations()
      .then((result) => {
        if (result.vinculos > 0) {
          logger.info('integrations.margens.contact_expiry.applied', {
            vinculos: result.vinculos,
            removedPhones: result.removedPhones,
            keptPhones: result.keptPhones,
            removedEmails: result.removedEmails,
          });
        }
      })
      .catch((error: unknown) => {
        logger.warn('integrations.margens.contact_expiry.unavailable', { errorName: error instanceof Error ? error.name : typeof error });
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
};

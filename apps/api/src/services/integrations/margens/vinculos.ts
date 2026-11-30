import type { ContactVinculo, ContactVinculoMargin } from '@prisma/client';

import { prisma } from '../../../lib/prisma';
import { fingerprintPhone } from '../../outreach/phone-hash';
import { isActiveSuppression, serializeSuppression } from '../../outreach/suppression';
import type { ActorRef } from './contract';
import { MARGENS_PROVIDER } from './credentials';
import { insertFeedbackEvents } from './feedback';

/**
 * Leitura dos vínculos e margens de um contato para a interface (GET /api/contacts/:contactId/vinculos).
 * `observedAt` é a data da leitura no portal: é ela que define o frescor da margem. A `personKey` (chave interna de
 * junção) e a trilha de telefones não saem daqui.
 */

type VinculoWithMargins = ContactVinculo & { margins: ContactVinculoMargin[] };

const iso = (date: Date | null | undefined): string | null => (date ? date.toISOString() : null);

const serializeMargin = (margin: ContactVinculoMargin) => ({
  product: margin.product,
  totalCents: margin.totalCents,
  reservedCents: margin.reservedCents,
  availableCents: margin.availableCents,
  availability: margin.availability,
  referencePeriod: margin.referencePeriod,
  observedAt: margin.observedAt.toISOString(),
  sourceOrigin: margin.sourceOrigin,
});

export const serializeVinculo = (vinculo: VinculoWithMargins, now: Date) => ({
  id: vinculo.id,
  source: vinculo.source,
  externalId: vinculo.externalId,
  convenio: { id: vinculo.convenioId, name: vinculo.convenioName },
  orgSeen: vinculo.orgSeen,
  matricula: vinculo.matricula,
  nameSeen: vinculo.nameSeen,
  cpfMasked: vinculo.cpfMasked,
  bondType: vinculo.bondType,
  situation: vinculo.situation,
  admissionDate: vinculo.admissionDate ? vinculo.admissionDate.toISOString().slice(0, 10) : null,
  lotacao: vinculo.lotacao,
  observedAt: vinculo.observedAt.toISOString(),
  handedOffAt: iso(vinculo.handedOffAt),
  /** Pedido de nova leitura de margem pendente (limpo quando chega uma leitura mais nova). */
  refreshRequestedAt: iso(vinculo.refreshRequestedAt),
  contacts: {
    source: vinculo.contactsSource,
    enrichedAt: iso(vinculo.contactsEnrichedAt),
    expiresAt: iso(vinculo.contactsExpiresAt),
    expiredAt: iso(vinculo.contactsExpiredAt),
    /** Venceu: a origem avisou (`expiredAt`) ou o prazo informado já passou. */
    expired: Boolean(vinculo.contactsExpiredAt) || Boolean(vinculo.contactsExpiresAt && vinculo.contactsExpiresAt.getTime() <= now.getTime()),
  },
  suppression: {
    suppressed: Boolean(vinculo.suppressedAt),
    reason: vinculo.suppressionReason,
    at: iso(vinculo.suppressedAt),
  },
  margins: [...vinculo.margins].sort((a, b) => a.product.localeCompare(b.product)).map(serializeMargin),
  createdAt: vinculo.createdAt.toISOString(),
  updatedAt: vinculo.updatedAt.toISOString(),
});

/** `null` quando o contato não existe neste tenant. */
export const loadContactVinculos = async (tenantId: string, contactId: string, now: Date = new Date()) => {
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, tenantId },
    select: { id: true, primaryPhone: true, isBlocked: true, deceasedAt: true },
  });
  if (!contact) {
    return null;
  }
  const fingerprint = fingerprintPhone(contact.primaryPhone);
  const [vinculos, suppressions] = await Promise.all([
    prisma.contactVinculo.findMany({
      where: { tenantId, contactId: contact.id },
      include: { margins: true },
      orderBy: { observedAt: 'desc' },
    }),
    fingerprint ? prisma.suppressionEntry.findMany({ where: { tenantId, phoneHash: fingerprint.hash }, orderBy: { createdAt: 'desc' } }) : Promise.resolve([]),
  ]);
  const activeSuppressions = (suppressions ?? []).filter((entry) => isActiveSuppression(entry, now));
  const items = (vinculos ?? []).map((vinculo) => serializeVinculo(vinculo, now));
  return {
    contactId: contact.id,
    contact: {
      isBlocked: contact.isBlocked,
      deceasedAt: iso(contact.deceasedAt),
      /** Supressões vigentes do telefone principal (é para ele que o envio sai). */
      suppressions: activeSuppressions.map(serializeSuppression),
    },
    /** Algum bloqueio de contato ativo vale: óbito, marca da origem em um vínculo ou supressão do telefone. */
    suppressed: Boolean(contact.deceasedAt) || items.some((item) => item.suppression.suppressed) || activeSuppressions.length > 0,
    items,
  };
};

/** Um novo pedido de leitura do mesmo vínculo só é aceito 24 h depois do anterior. */
export const REFRESH_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export type MarginRefreshRequestResult =
  | { status: 'requested'; requestedAt: Date }
  | { status: 'already_requested'; requestedAt: Date; retryAt: Date }
  | { status: 'not_found' };

/**
 * Pedido de nova leitura de margem (POST /api/contacts/:contactId/vinculos/:vinculoId/refresh-request). Marca
 * `refreshRequestedAt` e grava `margin.refresh_requested` na fila de retorno NA MESMA transação: aqui o evento é o
 * próprio fato, então se ele não puder ser gravado o pedido falha inteiro (nada fica marcado sem evento). O Margens
 * só registra o pedido para o operador; nenhuma consulta ao portal é disparada.
 *
 * `vinculoId` é o id do vínculo no LeadEngine (o `id` de GET .../vinculos); o id do Margens (`externalId`) também
 * serve. Sempre dentro do tenant e do contato informados.
 */
export const requestMarginRefresh = async ({
  tenantId,
  contactId,
  vinculoId,
  requestedBy,
  now = new Date(),
}: {
  tenantId: string;
  contactId: string;
  vinculoId: string;
  requestedBy: ActorRef;
  now?: Date;
}): Promise<MarginRefreshRequestResult> =>
  prisma.$transaction(async (tx) => {
    const vinculo = await tx.contactVinculo.findFirst({
      where: { tenantId, contactId, source: MARGENS_PROVIDER, OR: [{ id: vinculoId }, { externalId: vinculoId }] },
      select: { id: true, externalId: true },
    });
    if (!vinculo) {
      return { status: 'not_found' };
    }
    // Reserva atômica: dois pedidos simultâneos não passam juntos (o segundo não casa mais com a condição).
    const windowStart = new Date(now.getTime() - REFRESH_REQUEST_WINDOW_MS);
    const claimed = await tx.contactVinculo.updateMany({
      where: { id: vinculo.id, tenantId, OR: [{ refreshRequestedAt: null }, { refreshRequestedAt: { lte: windowStart } }] },
      data: { refreshRequestedAt: now },
    });
    if (claimed.count === 0) {
      const current = await tx.contactVinculo.findFirst({ where: { id: vinculo.id, tenantId }, select: { refreshRequestedAt: true } });
      const requestedAt = current?.refreshRequestedAt ?? now;
      return { status: 'already_requested', requestedAt, retryAt: new Date(requestedAt.getTime() + REFRESH_REQUEST_WINDOW_MS) };
    }
    // Fato do vínculo escolhido: só ele vai em `vinculoIds`.
    await insertFeedbackEvents(tx, {
      tenantId,
      contactId,
      vinculoIds: [vinculo.externalId],
      drafts: [
        {
          type: 'margin.refresh_requested',
          data: { requestedBy: { id: requestedBy.id, displayName: requestedBy.displayName.slice(0, 200) } },
          ref: `vinculo:${vinculo.id}:${now.toISOString()}`,
          occurredAt: now,
        },
      ],
      now,
    });
    return { status: 'requested', requestedAt: now };
  });

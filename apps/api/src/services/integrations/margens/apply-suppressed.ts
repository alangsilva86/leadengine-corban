import type { Prisma } from '@prisma/client';

import { revokeActiveConsents, revokeConsentsForPhone } from '../../outreach/consent';
import { createOutreachEvents } from '../../outreach/events';
import { fingerprintPhone } from '../../outreach/phone-hash';
import { addSuppression } from '../../outreach/suppression';
import type { ApplyOutcome, EventContext } from './apply-handoff';
import type { MargensEventRejectionCode } from './contract';
import { MARGENS_PROVIDER } from './credentials';
import { isValidE164 } from './phones';
import type { SuppressedData } from './schemas';

type Tx = Prisma.TransactionClient;

/**
 * `vinculo.suppressed`: a pessoa não pode mais ser contatada.
 *
 *   DO_NOT_CONTACT → pedido do titular: supressão OPT_OUT de cada telefone + OPT_OUT_RECEIVED + revogação dos
 *                    consentimentos — as mesmas peças do opt-out recebido pelo WhatsApp (opt-out-service.ts), mas SEM
 *                    mensagem de confirmação: a pessoa não escreveu para este número, nada é enviado.
 *   DECEASED       → contato bloqueado, data de óbito gravada, telefones suprimidos com DECEASED (motivo que a API
 *                    não remove) e consentimentos revogados.
 *
 * Vale para a PESSOA: além do vínculo do evento, alcança os outros vínculos do tenant com a mesma `personKey`, e
 * suprime também os telefones que o contato já tinha no CRM. A supressão por telefone é aplicada mesmo quando o
 * vínculo é desconhecido (o resultado sai `applied` com o aviso UNKNOWN_VINCULO) — nesse caso nenhum contato é
 * bloqueado só por ter o mesmo telefone.
 *
 * A marca no vínculo não é desfeita por eventos posteriores: reversão no Margens não é propagada.
 */
export const applySuppressed = async (tx: Tx, ctx: EventContext, data: SuppressedData): Promise<ApplyOutcome> => {
  const { tenantId, eventId, occurredAt, now } = ctx;
  const warnings = new Set<MargensEventRejectionCode>();
  const deceased = data.reason === 'DECEASED';
  const suppressionReason = deceased ? 'DECEASED' : 'OPT_OUT';
  const source = `margens:${data.reason.toLowerCase()}`;

  const eventPhones = new Map<string, string>();
  for (const raw of data.phones) {
    const fingerprint = isValidE164(raw) ? fingerprintPhone(raw) : null;
    if (!fingerprint) {
      warnings.add('INVALID_PHONE');
      continue;
    }
    eventPhones.set(fingerprint.digits, raw);
  }

  /* ---------------------------------------------------------------- vínculos e contatos da pessoa */
  const [byId, byPerson] = await Promise.all([
    tx.contactVinculo.findUnique({
      where: { tenantId_source_externalId: { tenantId, source: MARGENS_PROVIDER, externalId: data.vinculoId } },
      select: { id: true, contactId: true, suppressionReason: true },
    }),
    data.personKey
      ? tx.contactVinculo.findMany({
          where: { tenantId, source: MARGENS_PROVIDER, personKey: data.personKey },
          select: { id: true, contactId: true, suppressionReason: true },
        })
      : Promise.resolve([]),
  ]);
  const vinculos = new Map<string, { id: string; contactId: string; suppressionReason: string | null }>();
  for (const row of [...(byId ? [byId] : []), ...(byPerson ?? [])]) vinculos.set(row.id, row);
  if (vinculos.size === 0) {
    warnings.add('UNKNOWN_VINCULO');
  }
  const contactIds = [...new Set([...vinculos.values()].map((row) => row.contactId))];

  /* ---------------------------------------------------------------- telefones: os do evento + os do contato */
  const phones = new Map<string, { phone: string; contactId: string | null }>();
  for (const [digits, phone] of eventPhones) phones.set(digits, { phone, contactId: null });
  if (contactIds.length > 0) {
    const [contacts, contactPhones] = await Promise.all([
      tx.contact.findMany({ where: { tenantId, id: { in: contactIds } }, select: { id: true, primaryPhone: true } }),
      tx.contactPhone.findMany({ where: { tenantId, contactId: { in: contactIds } }, select: { contactId: true, phoneNumber: true } }),
    ]);
    const register = (phone: string | null, contactId: string) => {
      const fingerprint = fingerprintPhone(phone);
      if (!phone || !fingerprint) return;
      const known = phones.get(fingerprint.digits);
      phones.set(fingerprint.digits, { phone: known?.phone ?? phone, contactId: known?.contactId ?? contactId });
    };
    for (const row of contactPhones ?? []) register(row.phoneNumber, row.contactId);
    for (const row of contacts ?? []) register(row.primaryPhone, row.id);
  }

  let suppressionsCreated = 0;
  let consentsRevoked = 0;
  for (const { phone, contactId } of phones.values()) {
    const result = await addSuppression({ tenantId, phone, reason: suppressionReason, source, contactId }, tx);
    if (result?.created) suppressionsCreated += 1;
    // Consentimento de qualquer contato do tenant com este número deixa de valer.
    consentsRevoked += await revokeConsentsForPhone(tenantId, phone, now, tx);
  }
  for (const contactId of contactIds) {
    consentsRevoked += await revokeActiveConsents(tenantId, contactId, now, tx);
  }

  if (!deceased) {
    await createOutreachEvents(
      tx,
      (contactIds.length > 0 ? contactIds : [null]).map((contactId) => ({
        tenantId,
        type: 'OPT_OUT_RECEIVED' as const,
        code: 'MARGENS',
        contactId,
        details: {
          source,
          eventId,
          vinculoExternalId: data.vinculoId,
          phones: phones.size,
          newSuppressions: suppressionsCreated,
          confirmationSent: false,
        },
      }))
    );
  }

  /* ---------------------------------------------------------------- óbito: bloqueia o contato */
  if (deceased && contactIds.length > 0) {
    await tx.contact.updateMany({ where: { tenantId, id: { in: contactIds } }, data: { isBlocked: true } });
    // A primeira data informada fica (reenvio ou segundo vínculo não a altera).
    await tx.contact.updateMany({ where: { tenantId, id: { in: contactIds }, deceasedAt: null }, data: { deceasedAt: occurredAt } });
  }

  /* ---------------------------------------------------------------- marca nos vínculos (óbito não é rebaixado) */
  const toMark = [...vinculos.values()].filter((row) => deceased || row.suppressionReason !== 'DECEASED').map((row) => row.id);
  if (toMark.length > 0) {
    await tx.contactVinculo.updateMany({
      where: { tenantId, id: { in: toMark } },
      data: { suppressedAt: occurredAt, suppressionReason: data.reason },
    });
  }

  return {
    status: 'applied',
    warnings: [...warnings],
    summary: {
      type: 'vinculo.suppressed',
      reason: data.reason,
      vinculos: vinculos.size,
      contacts: contactIds.length,
      phones: phones.size,
      suppressionsCreated,
      consentsRevoked,
    },
  };
};

import type { ContactVinculo, Prisma } from '@prisma/client';

import { fingerprintPhone } from '../../outreach/phone-hash';
import { isActiveSuppression } from '../../outreach/suppression';
import { syncVinculoContactSet, type AttachPhonesResult, type ChannelContact } from './contact-channels';
import { applyConsentAttestation, type ConsentDecision } from './consent-attestation';
import type { MargensEventRejectionCode } from './contract';
import { MARGENS_PROVIDER } from './credentials';
import { emitContactFeedbackInTransaction } from './feedback';
import { recordMargensLegitimateInterest, summarizeLegitimateInterest, type LegitimateInterestOutcome } from './legitimate-interest';
import { loadPhoneOwners, normalizeIncomingPhones, sortByPreference, type IncomingPhone } from './phones';
import { parseVinculoMetadata, toMetadataJson, type VinculoMetadata } from './provenance';
import type { HandoffData, ParsedMarginSnapshot } from './schemas';

type Tx = Prisma.TransactionClient;

export type EventContext = { tenantId: string; eventId: string; occurredAt: Date; now: Date };

export type ApplyOutcome =
  | { status: 'applied'; warnings: MargensEventRejectionCode[]; summary: Record<string, unknown> }
  | { status: 'rejected'; code: MargensEventRejectionCode };

/**
 * `vinculo.handoff`: o operador do Margens encaminhou o vínculo para atendimento.
 *
 * Contato — a primeira regra que achar vence:
 *   1. o vínculo já é conhecido (tenant + origem + id externo);
 *   2. outro vínculo do tenant com a mesma `personKey` (mesma pessoa, outra matrícula/convênio);
 *   3. o dono de algum dos telefones enviados (na ordem de preferência), desde que esse contato não tenha vínculo
 *      de OUTRA pessoa (`personKey` diferente) — aí o telefone é tratado como pertencente a outro contato;
 *   4. senão, cria.
 * Telefone de outro contato não é movido nem causa erro: é ignorado e registrado na proveniência do vínculo.
 *
 * Nunca grava `Contact.document` (o CPF completo não trafega; a máscara fica só no vínculo). Garante UM lead por
 * contato (origem PARTNER, etapa `novo`); lead existente não tem a etapa alterada. Consentimento só pela declaração
 * explícita do evento (consent-attestation.ts). Cada telefone enviável e não suprimido ganha o registro da base legal
 * de legítimo interesse (legitimate-interest.ts), que só vale com a configuração do tenant ligada.
 *
 * `contacts` é o conjunto COMPLETO do vínculo (contact-channels.ts → syncVinculoContactSet): o que a integração tinha
 * posto e não veio mais sai, e os números Não Me Perturbe viram supressão. As margens são as da última leitura
 * (pode vir vazio) e substituem as vigentes quando a leitura não é mais antiga que a gravada.
 *
 * O que a lista de supressão JÁ sabia do telefone vale para o encaminhamento:
 *   * óbito (um `vinculo.suppressed` DECEASED que chegou antes, para vínculo ainda desconhecido): o contato criado
 *     aqui nasce bloqueado, com a data do óbito, e a declaração de consentimento não é aceita;
 *   * pedido do titular ou denúncia registrados no LeadEngine (não os que vieram do próprio Margens): sai
 *     `contact.opted_out` para este vínculo — o Margens precisa saber, mesmo o pedido sendo anterior.
 */

/** Supressões que nasceram no próprio Margens (`vinculo.suppressed`, Não Me Perturbe): devolvê-las seria eco. */
const cameFromMargens = (source: string | null | undefined): boolean => typeof source === 'string' && source.startsWith('margens:');

const describeMatricula = (matricula: string): string => (matricula ? `matrícula ${matricula}` : 'matrícula não informada');

const placeholderName = (name: string | null | undefined): boolean => {
  const value = (name ?? '').trim();
  return value.length === 0 || value === 'Contato WhatsApp' || /^\+?\d[\d\s().-]{6,}$/.test(value);
};

/** Anotação do operador: sem nada que pareça CPF/telefone (8+ dígitos seguidos) ou e-mail, mesmo que o emissor erre. */
export const sanitizeOperatorNote = (note: string | undefined): string | null => {
  if (typeof note !== 'string') {
    return null;
  }
  const cleaned = note
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[removido]')
    .replace(/\(?\+?\d(?:[\s().-]*\d){7,}/g, '[removido]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 500) : null;
};

const formatDate = (date: Date): string => date.toISOString().slice(0, 10).split('-').reverse().join('/');

export const replaceMargins = async (
  tx: Tx,
  tenantId: string,
  vinculoId: string,
  margins: readonly ParsedMarginSnapshot[]
): Promise<void> => {
  await tx.contactVinculoMargin.deleteMany({ where: { tenantId, vinculoId } });
  for (const margin of margins) {
    await tx.contactVinculoMargin.create({
      data: {
        tenantId,
        vinculoId,
        product: margin.product,
        totalCents: margin.totalCents ?? null,
        reservedCents: margin.reservedCents ?? null,
        availableCents: margin.availableCents ?? null,
        availability: margin.availability,
        referencePeriod: margin.referencePeriod ?? null,
        observedAt: margin.observedAt,
        sourceOrigin: margin.sourceOrigin,
      },
    });
  }
};

type MatchedBy = NonNullable<VinculoMetadata['handoff']>['matchedBy'];

const CONTACT_SELECT = {
  id: true,
  fullName: true,
  displayName: true,
  primaryPhone: true,
  primaryEmail: true,
  deceasedAt: true,
} satisfies Prisma.ContactSelect;

type HandoffContact = ChannelContact & { fullName: string; displayName: string | null };

/** O contato dono do telefone tem vínculo de outra pessoa? Então não é a pessoa deste encaminhamento. */
const belongsToAnotherPerson = async (tx: Tx, tenantId: string, contactId: string, personKey: string | undefined): Promise<boolean> => {
  if (!personKey) {
    return false;
  }
  const others = await tx.contactVinculo.findMany({
    where: { tenantId, contactId, source: MARGENS_PROVIDER, personKey: { not: null } },
    select: { personKey: true },
  });
  return (others ?? []).some((row) => row.personKey !== personKey);
};

export const applyHandoff = async (tx: Tx, ctx: EventContext, data: HandoffData): Promise<ApplyOutcome> => {
  const { tenantId, eventId, occurredAt, now } = ctx;
  const snapshot = data.vinculo;
  const warnings = new Set<MargensEventRejectionCode>();

  const incoming = normalizeIncomingPhones(data.contacts?.phones ?? []);
  const usable = incoming.filter((phone) => !phone.doNotDisturb);
  const consentDigits =
    data.consent && typeof data.consent === 'object'
      ? fingerprintPhone((data.consent as { phoneE164?: unknown }).phoneE164 as string | undefined)?.digits ?? null
      : null;
  /** Telefone do consentimento primeiro; depois a preferência da fonte. */
  const preferred: IncomingPhone[] = (() => {
    const ordered = sortByPreference(usable);
    const consentPhone = consentDigits ? ordered.find((phone) => phone.digits === consentDigits) : undefined;
    return consentPhone ? [consentPhone, ...ordered.filter((phone) => phone !== consentPhone)] : ordered;
  })();

  /* ---------------------------------------------------------------- 1–4. contato */
  const existingVinculo: ContactVinculo | null = await tx.contactVinculo.findUnique({
    where: { tenantId_source_externalId: { tenantId, source: MARGENS_PROVIDER, externalId: snapshot.vinculoId } },
  });
  let contactId: string | null = existingVinculo?.contactId ?? null;
  let matchedBy: MatchedBy = 'vinculo';

  if (!contactId && snapshot.personKey) {
    const samePerson = await tx.contactVinculo.findFirst({
      where: { tenantId, source: MARGENS_PROVIDER, personKey: snapshot.personKey },
      orderBy: { createdAt: 'asc' },
      select: { contactId: true },
    });
    if (samePerson) {
      contactId = samePerson.contactId;
      matchedBy = 'personKey';
    }
  }

  const owners = await loadPhoneOwners(
    tx,
    tenantId,
    usable.map((phone) => phone.digits)
  );
  if (!contactId) {
    for (const phone of preferred) {
      const owner = owners.get(phone.digits);
      if (owner && !(await belongsToAnotherPerson(tx, tenantId, owner.contactId, snapshot.personKey))) {
        contactId = owner.contactId;
        matchedBy = 'phone';
        break;
      }
    }
  }

  let contact: HandoffContact | null = contactId
    ? await tx.contact.findFirst({ where: { id: contactId, tenantId }, select: CONTACT_SELECT })
    : null;
  let bornDeceased = false;
  if (!contact) {
    matchedBy = 'created';
    // Óbito informado antes do encaminhamento (o telefone já está suprimido como DECEASED): nasce bloqueado.
    const deceased =
      incoming.length > 0
        ? await tx.suppressionEntry.findMany({
            where: { tenantId, reason: 'DECEASED', phoneHash: { in: incoming.map((phone) => phone.hash) } },
            orderBy: { createdAt: 'asc' },
          })
        : [];
    const deceasedEntry = (deceased ?? []).find((entry) => isActiveSuppression(entry, now)) ?? null;
    bornDeceased = deceasedEntry !== null;
    contact = await tx.contact.create({
      data: {
        tenantId,
        fullName: snapshot.nameSeen,
        displayName: snapshot.nameSeen,
        source: 'API',
        lifecycleStage: 'LEAD',
        ...(deceasedEntry ? { isBlocked: true, deceasedAt: deceasedEntry.createdAt } : {}),
        metadata: { origin: MARGENS_PROVIDER, createdByEventId: eventId },
      },
      select: CONTACT_SELECT,
    });
  } else if (placeholderName(contact.fullName)) {
    // Contato criado pelo WhatsApp só com o número: passa a ter o nome lido no portal.
    await tx.contact.update({ where: { id: contact.id }, data: { fullName: snapshot.nameSeen, displayName: snapshot.nameSeen } });
  }

  /* ---------------------------------------------------------------- telefones e e-mails */
  const siblings = await tx.contactVinculo.findMany({
    where: { tenantId, contactId: contact.id },
    select: { id: true, metadata: true, contactsExpiredAt: true, contactsExpiresAt: true },
  });
  const previousMetadata = parseVinculoMetadata(existingVinculo?.metadata);

  // `contacts: null` = encaminhado sem contato: nada muda nos telefones e e-mails do contato.
  const synced = data.contacts
    ? await syncVinculoContactSet(tx, {
        tenantId,
        contact,
        incoming,
        blockedPhones: data.contacts.blockedPhones,
        emails: data.contacts.emails,
        owners,
        siblings: siblings ?? [],
        vinculoId: existingVinculo?.id ?? null,
        previousMetadata,
        preferredDigits: consentDigits,
        eventId,
        at: occurredAt,
        now,
      })
    : null;
  const phones: AttachPhonesResult = synced?.phones ?? { provenance: [], onContact: new Map(), added: [] };

  /* ---------------------------------------------------------------- vínculo e margens */
  const metadata: VinculoMetadata = {
    ...(synced?.metadata ?? previousMetadata),
    handoff: {
      eventId,
      at: occurredAt.toISOString(),
      requestedBy: data.requestedBy,
      ...(data.approach ? { approach: data.approach } : {}),
      matchedBy,
    },
  };

  // Leitura mais antiga que a já gravada (entrega fora de ordem) não regride margem nem situação.
  const isFresh = !existingVinculo || snapshot.observedAt.getTime() >= existingVinculo.observedAt.getTime();
  const handedOffAt =
    existingVinculo?.handedOffAt && existingVinculo.handedOffAt.getTime() > occurredAt.getTime() ? existingVinculo.handedOffAt : occurredAt;

  const descriptive = {
    convenioId: snapshot.convenioId,
    convenioName: snapshot.convenioName,
    orgSeen: snapshot.orgSeen,
    matricula: snapshot.matricula,
    nameSeen: snapshot.nameSeen,
    cpfMasked: snapshot.cpfMasked ?? existingVinculo?.cpfMasked ?? null,
    // Ausente = o portal não exibiu o CPF desta vez; a chave já conhecida continua valendo.
    personKey: snapshot.personKey ?? existingVinculo?.personKey ?? null,
    bondType: snapshot.bondType || existingVinculo?.bondType || null,
    admissionDate: snapshot.admissionDate ? new Date(`${snapshot.admissionDate}T00:00:00.000Z`) : existingVinculo?.admissionDate ?? null,
    lotacao: snapshot.lotacao || existingVinculo?.lotacao || null,
    handedOffAt,
    ...(data.contacts
      ? {
          contactsSource: data.contacts.source,
          contactsEnrichedAt: data.contacts.enrichedAt,
          contactsExpiresAt: data.contacts.expiresAt,
          contactsExpiredAt: null,
        }
      : {}),
    metadata: toMetadataJson(metadata),
  };

  const vinculo = existingVinculo
    ? await tx.contactVinculo.update({
        where: { id: existingVinculo.id },
        data: {
          ...descriptive,
          ...(isFresh ? { observedAt: snapshot.observedAt, situation: snapshot.situation || existingVinculo.situation || null } : {}),
          // Reencaminhamento com leitura MAIS NOVA atende o pedido de nova leitura, como um `vinculo.margin_updated`.
          ...(snapshot.observedAt.getTime() > existingVinculo.observedAt.getTime() ? { refreshRequestedAt: null } : {}),
        },
      })
    : await tx.contactVinculo.create({
        data: {
          tenantId,
          contactId: contact.id,
          source: MARGENS_PROVIDER,
          externalId: snapshot.vinculoId,
          ...descriptive,
          situation: snapshot.situation || null,
          observedAt: snapshot.observedAt,
        },
      });
  if (isFresh) {
    // As margens da última leitura substituem as vigentes — inclusive por nenhuma (`margins: []`).
    await replaceMargins(tx, tenantId, vinculo.id, snapshot.margins);
  }

  /* ---------------------------------------------------------------- lead (um por contato; etapa intocada se já existe) */
  const requestedBy = { id: data.requestedBy.id, displayName: data.requestedBy.displayName };
  let lead = await tx.lead.findUnique({ where: { tenantId_contactId: { tenantId, contactId: contact.id } } });
  const leadCreated = !lead;
  if (!lead) {
    lead = await tx.lead.create({
      data: { tenantId, contactId: contact.id, source: 'PARTNER', stage: 'novo', status: 'NEW' },
    });
    await tx.leadActivity.create({
      data: {
        tenantId,
        leadId: lead.id,
        type: 'CREATED',
        title: 'Lead encaminhado pelo Margens',
        description: `${snapshot.convenioName} · ${describeMatricula(snapshot.matricula)}`,
        metadata: { source: MARGENS_PROVIDER, eventId, vinculoId: vinculo.id, vinculoExternalId: snapshot.vinculoId, requestedBy },
        occurredAt,
      },
    });
  }

  /* ---------------------------------------------------------------- anotação do operador → notas do lead */
  const note = sanitizeOperatorNote(data.note);
  if (note) {
    const line = `[Margens · ${requestedBy.displayName} · ${formatDate(occurredAt)}] ${note}`;
    const current = (lead.notes ?? '').trim();
    if (!current.split('\n').includes(line)) {
      await tx.lead.update({ where: { id: lead.id }, data: { notes: current ? `${current}\n${line}` : line } });
      await tx.leadActivity.create({
        data: {
          tenantId,
          leadId: lead.id,
          type: 'NOTE_ADDED',
          title: 'Anotação do operador (Margens)',
          description: note,
          metadata: { source: MARGENS_PROVIDER, eventId, vinculoId: vinculo.id, vinculoExternalId: snapshot.vinculoId, requestedBy },
          occurredAt,
        },
      });
    }
  }

  /* ---------------------------------------------------------------- consentimento (só o declarado e válido) */
  const consent: ConsentDecision = await applyConsentAttestation(tx, {
    tenantId,
    contact,
    rawConsent: data.consent,
    sentPhoneDigits: new Set(usable.map((phone) => phone.digits)),
    phonesOnContact: phones.onContact,
    vinculoExternalId: snapshot.vinculoId,
    vinculoSuppressed: Boolean(existingVinculo?.suppressedAt),
    eventId,
    now,
  });
  if (consent.status === 'invalid') {
    warnings.add('CONSENT_INVALID');
  }

  /* ---------------------------------------------------------------- base legal: legítimo interesse (sempre registrada) */
  const legitimateInterest: LegitimateInterestOutcome | null = data.contacts
    ? await recordMargensLegitimateInterest(tx, {
        tenantId,
        contactId: contact.id,
        phones: incoming,
        phonesOnContact: phones.onContact,
        vinculo: {
          externalId: snapshot.vinculoId,
          convenioId: vinculo.convenioId,
          convenioName: vinculo.convenioName,
          observedAt: vinculo.observedAt,
          suppressed: Boolean(vinculo.suppressedAt),
        },
        contactsSource: data.contacts.source,
        contactsEnrichedAt: data.contacts.enrichedAt,
        eventId,
        now,
      })
    : null;

  /* ---------------------------------------------------------------- pedido de saída anterior ao encaminhamento */
  // Telefones do evento (inclusive os Não Me Perturbe) e os que o contato já tinha: se algum está suprimido por
  // pedido do titular ou denúncia registrados AQUI, o Margens é avisado para este vínculo. Supressão que veio do
  // próprio Margens não volta (sem eco).
  const contactPhoneRows = await tx.contactPhone.findMany({ where: { tenantId, contactId: contact.id }, select: { phoneNumber: true } });
  const knownHashes = new Set<string>(incoming.map((phone) => phone.hash));
  for (const number of [contact.primaryPhone, ...(contactPhoneRows ?? []).map((row) => row.phoneNumber)]) {
    const fingerprint = fingerprintPhone(number);
    if (fingerprint) knownHashes.add(fingerprint.hash);
  }
  const holderRequests =
    knownHashes.size > 0
      ? ((await tx.suppressionEntry.findMany({ where: { tenantId, phoneHash: { in: [...knownHashes] }, reason: { in: ['OPT_OUT', 'COMPLAINT'] } } })) ?? []).filter(
          (entry) => isActiveSuppression(entry, now) && !cameFromMargens(entry.source)
        )
      : [];
  let optOutReported = 0;
  if (holderRequests.length > 0) {
    optOutReported = await emitContactFeedbackInTransaction(tx, {
      tenantId,
      contactId: contact.id,
      vinculoIds: [snapshot.vinculoId],
      drafts: [
        {
          type: 'contact.opted_out',
          data: { reason: holderRequests.some((entry) => entry.reason === 'OPT_OUT') ? 'OPT_OUT' : 'COMPLAINT' },
          // Um aviso por encaminhamento: o reenvio do mesmo evento não repete.
          ref: `handoff:${eventId}`,
          occurredAt: now,
        },
      ],
      now,
    });
  }

  return {
    status: 'applied',
    warnings: [...warnings],
    summary: {
      type: 'vinculo.handoff',
      contactId: contact.id,
      vinculoId: vinculo.id,
      leadId: lead.id,
      matchedBy,
      leadCreated,
      marginsReplaced: isFresh,
      phonesAdded: phones.added.length,
      phonesIgnored: phones.provenance.filter((entry) => entry.status === 'OWNED_BY_OTHER_CONTACT' || entry.status === 'DO_NOT_DISTURB').length,
      phonesRemoved: synced?.removedPhones ?? 0,
      emailsRemoved: synced?.removedEmails ?? 0,
      blockedSuppressions: synced?.blockedSuppressions ?? 0,
      ...(data.contacts ? { discarded: data.contacts.discarded } : {}),
      margins: isFresh ? snapshot.margins.length : null,
      bornDeceased,
      optOutReported: optOutReported > 0,
      consent: consent.status === 'invalid' ? `invalid:${consent.reason}` : consent.status,
      legitimateInterest: legitimateInterest ? summarizeLegitimateInterest(legitimateInterest) : null,
    },
  };
};

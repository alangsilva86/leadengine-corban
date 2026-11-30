import type { Contact, Lead, LeadActivity, MetaLeadForm, Prisma } from '@prisma/client';

import { fingerprintPhone } from '../../../outreach/phone-hash';
import { loadPhoneOwners } from '../../margens/phones';
import { formatCpf, type LeadAnswer, type MappedLead } from './mapping';
import { resolveLeadOwner, type OwnerDecision } from './owner';

type Tx = Prisma.TransactionClient;

/**
 * Gravação de um lead do Lead Ads no CRM, dentro da transação do recebimento (docs/meta-channels.md § 6 "Lead Ads").
 *
 *   * Pessoa identificada por CPF válido › telefone › e-mail, no tenant. Contato existente só tem preenchidos os
 *     campos VAZIOS (nunca sobrescreve) e mantém o dono; telefone/e-mail de OUTRO contato não são movidos.
 *   * Lead único por contato: novo → `CREATED`; existente → `NOTE_ADDED` "Novo envio do formulário X", histórico dos
 *     envios em `customFields.metaLeadAds.history` (até 20), etapa e origem intocadas.
 *   * Consentimento (formulário com `recordConsent`, exceto lead de teste) gravado direto, preso ao telefone
 *     informado (mesmo hash da lista de supressão). Não passa por `recordConsent` do outreach de propósito: aquele
 *     remove o OPT_OUT, e um envio de formulário nunca derruba uma supressão.
 */

export const LEAD_ADS_TAG = 'lead-ads';
export const LEAD_ADS_SOURCE = 'meta_lead_ads';
export const MAX_SUBMISSION_HISTORY = 20;

export type LeadSubmission = {
  intakeId: string;
  leadgenId: string;
  formId: string;
  formName: string;
  adId: string | null;
  adName: string | null;
  adsetId: string | null;
  campaignId: string | null;
  campaignName: string | null;
  platform: string | null;
  isOrganic: boolean;
  isTest: boolean;
  submittedAt: Date;
  disclaimers: Array<{ key: string; checked: boolean }>;
};

export type MatchedBy = 'document' | 'phone' | 'email' | null;

export type ApplyLeadResult = {
  contactId: string;
  leadId: string;
  matchedExisting: boolean;
  matchedBy: MatchedBy;
  leadCreated: boolean;
  ownerId: string | null;
  owner: OwnerDecision | null;
  consentRecorded: boolean;
  lead: Lead;
  leadActivity: LeadActivity;
};

const CONTACT_SELECT = {
  id: true,
  fullName: true,
  firstName: true,
  lastName: true,
  primaryPhone: true,
  primaryEmail: true,
  document: true,
  birthDate: true,
  ownerId: true,
  customFields: true,
} as const;

type MatchContact = Pick<
  Contact,
  'id' | 'fullName' | 'firstName' | 'lastName' | 'primaryPhone' | 'primaryEmail' | 'document' | 'birthDate' | 'ownerId' | 'customFields'
>;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};

/** Nome que não é nome: vazio, o padrão do WhatsApp ou só o número. */
export const isPlaceholderName = (name: string | null | undefined): boolean => {
  const value = (name ?? '').trim();
  return value.length === 0 || value === 'Contato WhatsApp' || /^\+?\d[\d\s().-]{6,}$/.test(value);
};

const platformLabel = (platform: string | null): string =>
  platform === 'ig' ? 'Instagram' : platform === 'fb' ? 'Facebook' : 'Facebook/Instagram';

/* ------------------------------------------------------------------------------------------------ dedupe */

export const findExistingContact = async (
  tx: Tx,
  tenantId: string,
  mapped: Pick<MappedLead, 'cpf' | 'phone' | 'email'>
): Promise<{ contact: MatchContact | null; matchedBy: MatchedBy; phoneOwnerId: string | null; emailOwnerId: string | null }> => {
  let contact: MatchContact | null = null;
  let matchedBy: MatchedBy = null;

  if (mapped.cpf) {
    contact = await tx.contact.findFirst({
      where: { tenantId, document: { in: [mapped.cpf, formatCpf(mapped.cpf)] } },
      orderBy: { createdAt: 'asc' },
      select: CONTACT_SELECT,
    });
    if (contact) matchedBy = 'document';
  }

  const phoneOwnerId = mapped.phone ? (await loadPhoneOwners(tx, tenantId, [mapped.phone.digits])).get(mapped.phone.digits)?.contactId ?? null : null;
  if (!contact && phoneOwnerId) {
    contact = await tx.contact.findFirst({ where: { id: phoneOwnerId, tenantId }, select: CONTACT_SELECT });
    if (contact) matchedBy = 'phone';
  }

  let emailOwnerId: string | null = null;
  if (mapped.email) {
    const row = await tx.contactEmail.findFirst({ where: { tenantId, email: mapped.email }, select: { contactId: true } });
    emailOwnerId =
      row?.contactId ??
      (await tx.contact.findFirst({ where: { tenantId, primaryEmail: mapped.email }, select: { id: true } }))?.id ??
      null;
  }
  if (!contact && emailOwnerId) {
    contact = await tx.contact.findFirst({ where: { id: emailOwnerId, tenantId }, select: CONTACT_SELECT });
    if (contact) matchedBy = 'email';
  }

  return { contact, matchedBy, phoneOwnerId, emailOwnerId };
};

/* ------------------------------------------------------------------------------------------------ contato */

const contactCustomFrom = (mapped: MappedLead): Record<string, unknown> => {
  const custom: Record<string, unknown> = {};
  if (mapped.city) custom.city = mapped.city;
  if (mapped.state) custom.state = mapped.state;
  if (mapped.invalidCpf) {
    custom.cpfInvalido = true;
    custom.cpfInformado = mapped.invalidCpf;
  }
  for (const [key, value] of Object.entries(mapped.rawLeftovers)) custom[key] = value;
  return custom;
};

const fallbackName = (submission: LeadSubmission) => `Lead ${platformLabel(submission.platform)} (${submission.formName})`.slice(0, 200);

const createContact = async (
  tx: Tx,
  { tenantId, mapped, submission, ownerId }: { tenantId: string; mapped: MappedLead; submission: LeadSubmission; ownerId: string | null }
): Promise<MatchContact> => {
  const fullName = mapped.fullName ?? fallbackName(submission);
  const contact = await tx.contact.create({
    data: {
      tenantId,
      fullName,
      displayName: fullName,
      firstName: mapped.firstName,
      lastName: mapped.lastName,
      document: mapped.cpf,
      birthDate: mapped.birthDate,
      primaryPhone: mapped.phone?.e164 ?? null,
      primaryEmail: mapped.email,
      source: 'CAMPAIGN',
      lifecycleStage: 'LEAD',
      ownerId,
      customFields: contactCustomFrom(mapped) as Prisma.InputJsonValue,
      metadata: { origin: LEAD_ADS_SOURCE, formId: submission.formId, leadgenId: submission.leadgenId } as Prisma.InputJsonValue,
    },
    select: CONTACT_SELECT,
  });
  // Linhas de telefone/e-mail como o cadastro manual (o trigger de contact_phones/contact_emails mantém o principal).
  if (mapped.phone) {
    await tx.contactPhone.create({
      data: { tenantId, contactId: contact.id, phoneNumber: mapped.phone.e164, type: 'MOBILE', label: 'Principal', isPrimary: true },
    });
  }
  if (mapped.email) {
    await tx.contactEmail.create({ data: { tenantId, contactId: contact.id, email: mapped.email, label: 'Principal', isPrimary: true } });
  }
  return contact;
};

/** Completa o contato existente: só campos vazios. Devolve o que foi preenchido (para a atividade). */
const fillContact = async (
  tx: Tx,
  {
    tenantId,
    contact,
    mapped,
    ownerId,
    phoneOwnerId,
    emailOwnerId,
  }: {
    tenantId: string;
    contact: MatchContact;
    mapped: MappedLead;
    ownerId: string | null;
    phoneOwnerId: string | null;
    emailOwnerId: string | null;
  }
): Promise<string[]> => {
  const filled: string[] = [];
  const data: Prisma.ContactUpdateInput = {};

  if (mapped.fullName && isPlaceholderName(contact.fullName)) {
    data.fullName = mapped.fullName;
    data.displayName = mapped.fullName;
    filled.push('fullName');
  }
  if (mapped.firstName && !contact.firstName) {
    data.firstName = mapped.firstName;
    filled.push('firstName');
  }
  if (mapped.lastName && !contact.lastName) {
    data.lastName = mapped.lastName;
    filled.push('lastName');
  }
  if (mapped.cpf && !contact.document) {
    data.document = mapped.cpf;
    filled.push('document');
  }
  if (mapped.birthDate && !contact.birthDate) {
    data.birthDate = mapped.birthDate;
    filled.push('birthDate');
  }
  if (ownerId && !contact.ownerId) {
    data.owner = { connect: { id: ownerId } };
    filled.push('ownerId');
  }
  const currentCustom = asRecord(contact.customFields);
  const incomingCustom = contactCustomFrom(mapped);
  // CPF inválido não marca um contato que já tem documento.
  if (contact.document || mapped.cpf) {
    delete incomingCustom.cpfInvalido;
    delete incomingCustom.cpfInformado;
  }
  const newCustomKeys = Object.keys(incomingCustom).filter((key) => currentCustom[key] === undefined || currentCustom[key] === null || currentCustom[key] === '');
  if (newCustomKeys.length > 0) {
    data.customFields = { ...currentCustom, ...Object.fromEntries(newCustomKeys.map((key) => [key, incomingCustom[key]])) } as Prisma.InputJsonValue;
    filled.push(...newCustomKeys.map((key) => `customFields.${key}`));
  }
  if (Object.keys(data).length > 0) {
    await tx.contact.update({ where: { id: contact.id }, data });
  }

  // Telefone: de ninguém → entra (principal se o contato não tem); de outro contato → não é movido.
  if (mapped.phone && !phoneOwnerId) {
    const makePrimary = !contact.primaryPhone;
    if (makePrimary) {
      await tx.contactPhone.updateMany({ where: { tenantId, contactId: contact.id, isPrimary: true }, data: { isPrimary: false } });
    }
    await tx.contactPhone.create({
      data: {
        tenantId,
        contactId: contact.id,
        phoneNumber: mapped.phone.e164,
        type: 'MOBILE',
        label: makePrimary ? 'Principal' : 'Lead Ads',
        isPrimary: makePrimary,
      },
    });
    if (makePrimary) await tx.contact.update({ where: { id: contact.id }, data: { primaryPhone: mapped.phone.e164 } });
    filled.push(makePrimary ? 'primaryPhone' : 'phones');
  }
  if (mapped.email && !emailOwnerId) {
    const makePrimary = !contact.primaryEmail;
    if (makePrimary) {
      await tx.contactEmail.updateMany({ where: { tenantId, contactId: contact.id, isPrimary: true }, data: { isPrimary: false } });
    }
    await tx.contactEmail.create({
      data: { tenantId, contactId: contact.id, email: mapped.email, label: makePrimary ? 'Principal' : 'Lead Ads', isPrimary: makePrimary },
    });
    if (makePrimary) await tx.contact.update({ where: { id: contact.id }, data: { primaryEmail: mapped.email } });
    filled.push(makePrimary ? 'primaryEmail' : 'emails');
  }
  return filled;
};

/* ------------------------------------------------------------------------------------------------ lead */

type SubmissionRecord = {
  formId: string;
  formName: string;
  leadgenId: string;
  adId: string | null;
  adName: string | null;
  adsetId: string | null;
  campaignId: string | null;
  campaignName: string | null;
  platform: string | null;
  isOrganic: boolean;
  isTest: boolean;
  submittedAt: string;
  answers: LeadAnswer[];
};

const toSubmissionRecord = (submission: LeadSubmission, answers: LeadAnswer[]): SubmissionRecord => ({
  formId: submission.formId,
  formName: submission.formName,
  leadgenId: submission.leadgenId,
  adId: submission.adId,
  adName: submission.adName,
  adsetId: submission.adsetId,
  campaignId: submission.campaignId,
  campaignName: submission.campaignName,
  platform: submission.platform,
  isOrganic: submission.isOrganic,
  isTest: submission.isTest,
  submittedAt: submission.submittedAt.toISOString(),
  answers,
});

/**
 * `metaLeadAds` = envio mais recente + `history` (os anteriores, do mais novo para o mais antigo, até 20). Envio
 * que chega fora de ordem (importação de um lead antigo) vai para o histórico, não vira o "atual".
 */
export const mergeMetaLeadAds = (previous: unknown, incoming: SubmissionRecord): Record<string, unknown> => {
  const prev = asRecord(previous);
  const entries: SubmissionRecord[] = [incoming];
  if (typeof prev.leadgenId === 'string') {
    const { history: _ignored, ...latest } = prev;
    entries.push(latest as unknown as SubmissionRecord);
  }
  if (Array.isArray(prev.history)) entries.push(...(prev.history as SubmissionRecord[]));
  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    if (!entry || typeof entry.leadgenId !== 'string' || seen.has(entry.leadgenId)) return false;
    seen.add(entry.leadgenId);
    return true;
  });
  unique.sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt));
  const [latest, ...history] = unique;
  return { ...latest, history: history.slice(0, MAX_SUBMISSION_HISTORY) };
};

const describeSubmission = (submission: LeadSubmission): string =>
  [
    platformLabel(submission.platform),
    submission.isOrganic ? 'orgânico' : null,
    submission.adName ? `anúncio "${submission.adName}"` : submission.adId ? `anúncio ${submission.adId}` : null,
    submission.campaignName ? `campanha "${submission.campaignName}"` : null,
    submission.isTest ? 'lead de teste' : null,
  ]
    .filter(Boolean)
    .join(' · ');

/* ------------------------------------------------------------------------------------------------ consentimento */

export const buildConsentText = (submission: LeadSubmission, phoneLast4: string): string => {
  const when = submission.submittedAt.toISOString();
  const lines = [
    `Envio do formulário "${submission.formName}" (Lead Ads da Meta, ${platformLabel(submission.platform)}) em ${when}, com o telefone final ${phoneLast4}, pedindo contato.`,
    `Formulário ${submission.formId}, lead ${submission.leadgenId}${submission.adId ? `, anúncio ${submission.adId}` : ''}.`,
  ];
  if (submission.disclaimers.length > 0) {
    lines.push('Caixas de consentimento do formulário:');
    for (const disclaimer of submission.disclaimers) {
      lines.push(`- ${disclaimer.key}: ${disclaimer.checked ? 'marcada' : 'não marcada'}`);
    }
  }
  return lines.join('\n').slice(0, 5_000);
};

/* ------------------------------------------------------------------------------------------------ orquestração */

export const applyLeadIntake = async (
  tx: Tx,
  {
    tenantId,
    form,
    assetQueueId,
    mapped,
    submission,
  }: {
    tenantId: string;
    form: Pick<MetaLeadForm, 'tenantId' | 'formId' | 'name' | 'ownerStrategy' | 'ownerId' | 'queueId' | 'tags' | 'recordConsent'>;
    assetQueueId: string | null;
    mapped: MappedLead;
    submission: LeadSubmission;
  }
): Promise<ApplyLeadResult> => {
  const match = await findExistingContact(tx, tenantId, mapped);
  const existingLead = match.contact
    ? await tx.lead.findUnique({ where: { tenantId_contactId: { tenantId, contactId: match.contact.id } } })
    : null;

  // Dono: o do contato (ou do lead) existente; senão a regra do formulário.
  let owner: OwnerDecision | null = null;
  let ownerId = match.contact?.ownerId ?? existingLead?.userId ?? null;
  if (!ownerId) {
    owner = await resolveLeadOwner(tx, form, assetQueueId);
    ownerId = owner.userId;
  }

  let contact: MatchContact;
  let filled: string[] = [];
  if (match.contact) {
    contact = match.contact;
    filled = await fillContact(tx, {
      tenantId,
      contact,
      mapped,
      ownerId,
      // Com dono (este contato ou outro), o telefone/e-mail não é adicionado de novo nem movido.
      phoneOwnerId: match.phoneOwnerId,
      emailOwnerId: match.emailOwnerId,
    });
  } else {
    contact = await createContact(tx, { tenantId, mapped, submission, ownerId });
  }

  const record = toSubmissionRecord(submission, mapped.answers);
  const tags = [...new Set([...(existingLead?.tags ?? []), ...(form.tags ?? []), LEAD_ADS_TAG])];
  let lead: Lead;
  if (existingLead) {
    const currentCustom = asRecord(existingLead.customFields);
    const customFields: Record<string, unknown> = { ...currentCustom };
    for (const [key, value] of Object.entries(mapped.leadCustom)) {
      if (customFields[key] === undefined || customFields[key] === null || customFields[key] === '') customFields[key] = value;
    }
    customFields.metaLeadAds = mergeMetaLeadAds(currentCustom.metaLeadAds, record);
    lead = await tx.lead.update({
      where: { id: existingLead.id },
      data: {
        tags,
        customFields: customFields as Prisma.InputJsonValue,
        ...(!existingLead.userId && ownerId ? { userId: ownerId } : {}),
      },
    });
  } else {
    lead = await tx.lead.create({
      data: {
        tenantId,
        contactId: contact.id,
        source: submission.isOrganic ? 'SOCIAL_MEDIA' : 'PAID_ADS',
        stage: 'novo',
        status: 'NEW',
        userId: ownerId,
        tags,
        customFields: { ...mapped.leadCustom, metaLeadAds: { ...record, history: [] } } as Prisma.InputJsonValue,
      },
    });
  }

  const activityMetadata = {
    source: LEAD_ADS_SOURCE,
    intakeId: submission.intakeId,
    leadgenId: submission.leadgenId,
    formId: submission.formId,
    adId: submission.adId,
    campaignId: submission.campaignId,
    platform: submission.platform,
    isTest: submission.isTest,
    matchedBy: match.matchedBy,
    filled,
    ...(owner ? { ownerStrategy: owner.strategy, ownerReason: owner.reason } : {}),
    ...(mapped.phone && match.phoneOwnerId && match.phoneOwnerId !== contact.id ? { phoneOwnedByOtherContact: true } : {}),
  };
  const leadActivity = await tx.leadActivity.create({
    data: existingLead
      ? {
          tenantId,
          leadId: lead.id,
          type: 'NOTE_ADDED',
          title: `Novo envio do formulário ${submission.formName}`,
          description: describeSubmission(submission),
          metadata: activityMetadata as Prisma.InputJsonValue,
          occurredAt: submission.submittedAt,
        }
      : {
          tenantId,
          leadId: lead.id,
          type: 'CREATED',
          title: `Lead recebido do formulário ${submission.formName}`,
          description: describeSubmission(submission),
          metadata: activityMetadata as Prisma.InputJsonValue,
          occurredAt: submission.submittedAt,
        },
  });

  let consentRecorded = false;
  const phone = mapped.phone ? fingerprintPhone(mapped.phone.e164) : null;
  if (form.recordConsent && !submission.isTest && phone) {
    await tx.contactConsent.create({
      data: {
        tenantId,
        contactId: contact.id,
        legalBasis: 'CONSENT',
        sourceType: 'INBOUND',
        source: `${LEAD_ADS_SOURCE}:${submission.formId}`,
        collectedAt: submission.submittedAt,
        consentText: buildConsentText(submission, phone.last4),
        consentVersion: submission.formId,
        evidenceUrl: null,
        recordedById: null,
        phoneHash: phone.hash,
        phoneLast4: phone.last4,
      },
    });
    consentRecorded = true;
  }

  return {
    contactId: contact.id,
    leadId: lead.id,
    matchedExisting: Boolean(match.contact),
    matchedBy: match.matchedBy,
    leadCreated: !existingLead,
    ownerId,
    owner,
    consentRecorded,
    lead,
    leadActivity,
  };
};

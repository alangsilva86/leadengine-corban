import { ConflictError, NotFoundError } from '@ticketz/core';
import type { SuppressionEntry } from '@prisma/client';

import { logger } from '../../config/logger';
import { prisma } from '../../lib/prisma';
import type { BudgetFactor } from './budget';
import {
  ACTIVE_CONSENT_SCAN,
  integrationLegitimateInterestWhere,
  pickFirstContactConsent,
  pickFirstContactLegitimateInterest,
} from './consent';
import { checkFirstMessageContent, type OutboundContentSummary } from './content';
import { OutreachPolicyError, type OutreachErrorCode } from './errors';
import { recordOutreachEvent, recordOutreachEventWithRetry } from './events';
import { evaluateContactFrequency } from './frequency';
import { loadInstanceSnapshot, resolveSnapshotPause } from './health';
import { evaluateContactHours, resolveTimeZone } from './hours';
import {
  applyInstanceStateSignal,
  BROKER_STATE_FRESH_MS,
  normalizeInstancePhone,
  parseInstanceOutreachState,
  patchInstanceOutreachState,
  persistHealthPause,
  refreshInstanceStateFromBroker,
  resolveHardStop,
  toDate,
  withInstanceLock,
  type BrokerInstanceFetcher,
  type InstanceOutreachState,
} from './instance-state';
import { fingerprintPhone } from './phone-hash';
import { addSuppression, findActiveSuppressionsByHash } from './suppression';
import { loadOutreachSettings, type OutreachSettings } from './settings';
import { expireContactChannelsIfDue } from '../integrations/margens/contact-expiry';
import { emitNumberNotOnWhatsApp, emitOutreachSent } from '../integrations/margens/feedback-emitters';

/**
 * Motor de política de envio (docs/outreach-guardrails.md). Chamado no ponto único de despacho
 * (services/tickets/messaging/send-message.ts) — cobre todas as rotas, a IA e os envios em lote.
 *
 *   * Resposta (INBOUND do contato no mesmo ticket + instância nas últimas 24 h): liberada, salvo bloqueio total do
 *     número, contato bloqueado ou opt-out POSTERIOR à mensagem recebida.
 *   * Iniciada pela empresa: primeiro contato (nunca escreveu nesta instância, ou há mais de 90 dias) ou
 *     reengajamento (escreveu nos últimos 90 dias). Checagens 1–12 na ordem da tabela; a primeira falha vence.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SERVICE_WINDOW_MS = 24 * HOUR_MS;
/**
 * Por quanto tempo a reserva de um número (lastFirstContactAt) conta no teto do tenant sem o FIRST_CONTACT_SENT
 * correspondente: é o intervalo entre reservar a vez e o transporte responder. Passado isso sem evento, o envio
 * falhou de vez (falha definitiva não conta no orçamento).
 */
const TENANT_RESERVATION_PENDING_MS = 5 * 60_000;
const REENGAGEMENT_WINDOW_MS = 90 * DAY_MS;

export type SendKind = 'REPLY' | 'FIRST_CONTACT' | 'REENGAGEMENT';
export type PolicyPhase = 'precheck' | 'dispatch';
export type PolicyPurpose = 'DEFAULT' | 'OPT_OUT_CONFIRMATION';

export type KitvoxAuthorization = {
  credentialId: string;
  eventKey: string;
  phone: string;
};

/** Campos do contato que a política lê. */
export type PolicyContact = {
  isBlocked: boolean;
  primaryPhone: string | null;
  timezone: string | null;
  isInssBeneficiary: boolean;
  inssBenefitGrantedAt: Date | null;
};

export type SendPolicyInput = {
  tenantId: string;
  /** `null` = ticket ainda não existe (pré-checagem de sendToContact): não há janela de resposta. */
  ticketId: string | null;
  contactId: string;
  instanceId: string | null;
  content?: OutboundContentSummary | null;
  phase?: PolicyPhase;
  /** Só código do servidor define (nunca vem do cliente HTTP). */
  purpose?: PolicyPurpose;
  /** Aceite administrado pela Kitvox, atribuído pelo servidor após autenticar o webhook. Válido para este disparo. */
  kitvoxAuthorization?: KitvoxAuthorization;
  /**
   * Contato que o chamador acabou de ler neste mesmo envio (`where: { id: contactId, tenantId }`), para não reler a
   * mesma linha: send-message.ts lê o contato (telefone) imediatamente antes da fase `dispatch`. Só código do servidor.
   */
  contact?: PolicyContact | null;
  now?: Date;
};

/**
 * Base legal que liberou um primeiro contato (checagem 3). `recordId` = id do registro em `contact_consents`;
 * `reference` = referência do parecer jurídico vigente no tenant (só para LEGITIMATE_INTEREST). Sem dado pessoal.
 */
export type FirstContactLegalBasis =
  | { basis: 'CONSENT' | 'LEGITIMATE_INTEREST'; recordId: string; reference: string | null }
  | { basis: 'KITVOX_AUTHORIZATION'; credentialId: string; eventKey: string };

export type SendPolicyDecision = {
  kind: SendKind;
  tenantId: string;
  contactId: string;
  instanceId: string;
  phone: string | null;
  /** Primeiro contato que reservou a vez (ritmo) na fase de despacho. */
  reserved: boolean;
  /** Só primeiro contato: o que liberou a checagem 3 (vai para o FIRST_CONTACT_SENT). */
  legalBasis?: FirstContactLegalBasis | null;
};

/** Recusa da checagem 3 quando o lead tem registro de legítimo interesse, mas a configuração está desligada. */
const MISSING_LEGAL_BASIS_LEGITIMATE_INTEREST_DISABLED =
  'Este lead veio do Margens com registro de legítimo interesse, mas a abordagem por legítimo interesse está desligada nas configurações da empresa. Peça a um administrador para ligá-la (com a referência do parecer jurídico) ou registre o consentimento do contato.';

export type PolicyDependencies = {
  brokerFetcher?: BrokerInstanceFetcher;
  loadSettings?: (tenantId: string) => Promise<OutreachSettings>;
  /** Vencimento do contato vindo do Margens (padrão: contact-expiry.ts → expireContactChannelsIfDue). */
  expireContactChannels?: (input: { tenantId: string; contactId: string; now: Date }) => Promise<{ applied: boolean; primaryPhoneRemoved: boolean }>;
};

const fail = (code: OutreachErrorCode, details: Record<string, unknown> = {}, message?: string): never => {
  throw new OutreachPolicyError(code, details, message);
};

const iso = (date: Date | null | undefined): string | null => (date ? date.toISOString() : null);

/** Opt-out vence outras listas; o restante vira CONTACT_SUPPRESSED com o motivo. */
const pickSuppression = (entries: readonly SuppressionEntry[]) =>
  entries.find((entry) => entry.reason === 'OPT_OUT') ?? entries[0] ?? null;

export const evaluateSendPolicy = async (
  input: SendPolicyInput,
  deps: PolicyDependencies = {}
): Promise<SendPolicyDecision> => {
  const { tenantId, ticketId, contactId, instanceId, kitvoxAuthorization } = input;
  const now = input.now ?? new Date();
  const phase = input.phase ?? 'precheck';
  const purpose = input.purpose ?? 'DEFAULT';

  if (!instanceId) {
    throw new ConflictError('Selecione uma instância WhatsApp para enviar.');
  }

  const nowMs = now.getTime();
  const loadSuppressions = (phone: string | null | undefined): Promise<SuppressionEntry[]> => {
    const fingerprint = fingerprintPhone(phone);
    return fingerprint ? findActiveSuppressionsByHash(tenantId, fingerprint.hash, now) : Promise.resolve([]);
  };
  // Caminho mais comum (resposta): contato, instância, janela de 24 h e supressão — em paralelo quando o contato já
  // veio do chamador (fase de despacho), senão a supressão espera o telefone do contato.
  const prefetchedContact = input.contact ?? null;
  const [contact, instance, inbound, prefetchedSuppressions] = await Promise.all([
    prefetchedContact
      ? Promise.resolve(prefetchedContact)
      : prisma.contact.findFirst({
          where: { id: contactId, tenantId },
          select: {
            isBlocked: true,
            primaryPhone: true,
            timezone: true,
            isInssBeneficiary: true,
            inssBenefitGrantedAt: true,
          },
        }),
    prisma.whatsAppInstance.findFirst({
      where: { id: instanceId, tenantId },
      select: { id: true, brokerId: true, metadata: true, phoneNumber: true },
    }),
    ticketId
      ? prisma.message.findFirst({
          where: {
            tenantId,
            ticketId,
            contactId,
            instanceId,
            direction: 'INBOUND',
            externalId: { not: null },
            createdAt: { gt: new Date(nowMs - SERVICE_WINDOW_MS) },
            AND: [
              { metadata: { path: ['normalizedTimestamp'], gt: nowMs - SERVICE_WINDOW_MS } },
              { metadata: { path: ['normalizedTimestamp'], lte: nowMs } },
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, createdAt: true },
        })
      : Promise.resolve(null),
    prefetchedContact ? loadSuppressions(prefetchedContact.primaryPhone) : Promise.resolve(null),
  ]);

  if (!contact) throw new NotFoundError('Contact', contactId);
  if (!instance) throw new NotFoundError('WhatsAppInstance', instanceId);
  if (kitvoxAuthorization) {
    const authorizedPhone = fingerprintPhone(kitvoxAuthorization.phone);
    if (!authorizedPhone || authorizedPhone.hash !== fingerprintPhone(contact.primaryPhone)?.hash) {
      throw new ConflictError('O telefone do contato mudou após a solicitação da Kitvox. Confira o destino do envio.');
    }
  }

  const suppressions = prefetchedSuppressions ?? (await loadSuppressions(contact.primaryPhone));
  let state = parseInstanceOutreachState(instance.metadata);

  let kind: SendKind = 'REPLY';
  const decision = (): SendPolicyDecision => ({
    kind,
    tenantId,
    contactId,
    instanceId,
    phone: contact.primaryPhone ?? null,
    reserved: false,
  });

  const block = async (code: OutreachErrorCode, details: Record<string, unknown> = {}, message?: string): Promise<never> => {
    await recordOutreachEvent({
      tenantId,
      type: 'BLOCKED',
      code,
      contactId,
      instanceId,
      details: { ...details, kind, phase, ticketId },
    });
    return fail(code, details, message);
  };

  const checkHardStop = async (): Promise<void> => {
    const hardStop = resolveHardStop(state, now);
    if (hardStop) {
      await block('NUMBER_RESTRICTED', { reason: hardStop.reason, until: iso(hardStop.until), hardStop: true });
    }
  };

  /* ---------------------------------------------------------------- Resposta na janela de 24 h */
  if (inbound) {
    if (contact.isBlocked) {
      await block('CONTACT_SUPPRESSED', { reason: 'CONTACT_BLOCKED' }, 'O contato está bloqueado para comunicação.');
    }
    const optOut = suppressions.find((entry) => entry.reason === 'OPT_OUT');
    const inboundAt = inbound.createdAt instanceof Date ? inbound.createdAt.getTime() : 0;
    if (optOut && purpose !== 'OPT_OUT_CONFIRMATION' && optOut.createdAt.getTime() > inboundAt) {
      await block('CONTACT_OPTED_OUT', { reason: 'OPT_OUT', optedOutAt: optOut.createdAt.toISOString() });
    }
    await checkHardStop();
    return decision();
  }

  /* ---------------------------------------------------------------- Iniciada pela empresa */
  // 0. Contato vindo do Margens com o prazo vencido: o vencimento é aplicado aqui mesmo (telefone e e-mail que vieram
  // de lá e nunca tiveram conversa são removidos). Se o telefone principal saiu, este envio não tem mais para onde ir.
  const expiry = await (deps.expireContactChannels ?? expireContactChannelsIfDue)({ tenantId, contactId, now });
  if (expiry.primaryPhoneRemoved) {
    await block('CONTACT_DATA_EXPIRED', { reason: 'MARGENS_CONTACT_EXPIRED' });
  }

  const settings = await (deps.loadSettings ?? loadOutreachSettings)(tenantId);
  const limits = settings.limits;

  // Número da instância mudou (outro chip) desde o último estado gravado: registra e zera rampa/primeira conexão.
  const rowPhone = normalizeInstancePhone(instance.phoneNumber);
  if (rowPhone && rowPhone !== state.phoneNumber) {
    const applied = await applyInstanceStateSignal({
      tenantId,
      instanceId,
      signal: { phoneNumber: rowPhone },
      source: 'phone_number_sync',
      now,
      limits,
    });
    if (applied) state = applied.state;
  }

  // Reengajamento só conta mensagens recebidas pelo número ATUAL da instância (depois de um reset/troca de chip
  // o histórico do número anterior não vale: é primeiro contato).
  const numberSince = toDate(state.numberSince);
  const classificationFloor = Math.max(nowMs - REENGAGEMENT_WINDOW_MS, numberSince?.getTime() ?? 0);
  const lastInbound = await prisma.message.findFirst({
    where: { tenantId, contactId, instanceId, direction: 'INBOUND', createdAt: { gte: new Date(classificationFloor) } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  kind = lastInbound ? 'REENGAGEMENT' : 'FIRST_CONTACT';
  const isFirstContact = kind === 'FIRST_CONTACT';

  // 1. Outreach desligado: comportamento de antes (só respostas), com código próprio.
  if (!settings.enabled) {
    await block('OUTREACH_DISABLED', {});
  }

  // 2. Supressão (qualquer motivo) ou contato bloqueado.
  const suppression = pickSuppression(suppressions);
  if (suppression?.reason === 'OPT_OUT') {
    await block('CONTACT_OPTED_OUT', { reason: 'OPT_OUT', optedOutAt: suppression.createdAt.toISOString() });
  } else if (suppression) {
    await block('CONTACT_SUPPRESSED', { reason: suppression.reason });
  } else if (contact.isBlocked) {
    await block('CONTACT_SUPPRESSED', { reason: 'CONTACT_BLOCKED' }, 'O contato está bloqueado para comunicação.');
  }

  // 3. Base legal (só primeiro contato). O aceite vale para um telefone: consentimento com telefone registrado só
  // serve quando esse é o telefone principal atual (é para ele que o envio sai). Trocar o principal — pelo CRM, ou
  // porque o contato de um vínculo venceu e outro número assumiu — não leva o aceite junto.
  // Sem consentimento, passa também o legítimo interesse (lead do Margens): configuração ligada no tenant E registro
  // da integração, não revogado, preso ao telefone principal atual. A leitura extra só acontece sem consentimento.
  let consent: Awaited<ReturnType<typeof prisma.contactConsent.findFirst>> = null;
  let legalBasis: FirstContactLegalBasis | null = null;
  if (isFirstContact) {
    const consents = await prisma.contactConsent.findMany({
      where: { tenantId, contactId, revokedAt: null, legalBasis: 'CONSENT' },
      orderBy: { createdAt: 'desc' },
      take: ACTIVE_CONSENT_SCAN,
    });
    const picked = pickFirstContactConsent(consents ?? [], contact.primaryPhone);
    consent = picked.consent;
    if (consent) {
      legalBasis = { basis: 'CONSENT', recordId: consent.id, reference: null };
    } else if (kitvoxAuthorization) {
      legalBasis = {
        basis: 'KITVOX_AUTHORIZATION',
        credentialId: kitvoxAuthorization.credentialId,
        eventKey: kitvoxAuthorization.eventKey,
      };
    } else {
      const legitimateInterestSettings = settings.legalBasis.legitimateInterest;
      const records = await prisma.contactConsent.findMany({
        where: integrationLegitimateInterestWhere(tenantId, contactId),
        orderBy: { createdAt: 'desc' },
        take: ACTIVE_CONSENT_SCAN,
      });
      const legitimate = pickFirstContactLegitimateInterest(records ?? [], contact.primaryPhone);
      if (legitimateInterestSettings.enabled && legitimate.record) {
        legalBasis = {
          basis: 'LEGITIMATE_INTEREST',
          recordId: legitimate.record.id,
          reference: legitimateInterestSettings.reference,
        };
      } else {
        const disabledWithRecord = !legitimateInterestSettings.enabled && legitimate.record !== null;
        await block(
          'MISSING_LEGAL_BASIS',
          {
            required: ['legalBasis=CONSENT', 'source', 'collectedAt', 'consentText'],
            legitimateInterestEnabled: legitimateInterestSettings.enabled,
            ...(disabledWithRecord
              ? { reason: 'LEGITIMATE_INTEREST_DISABLED' }
              : picked.otherPhone
                ? { reason: 'CONSENT_FOR_ANOTHER_PHONE', consentPhoneLast4: picked.otherPhone.phoneLast4 ?? null }
                : legitimateInterestSettings.enabled && legitimate.otherPhone
                  ? { reason: 'LEGITIMATE_INTEREST_FOR_ANOTHER_PHONE', legitimateInterestPhoneLast4: legitimate.otherPhone.phoneLast4 ?? null }
                  : {}),
          },
          disabledWithRecord ? MISSING_LEGAL_BASIS_LEGITIMATE_INTEREST_DISABLED : undefined
        );
      }
    }
  }

  // 4. Beneficiário do INSS (IN 138/2022, art. 35, II e VII).
  if (isFirstContact && contact.isInssBeneficiary) {
    const grantedAt = contact.inssBenefitGrantedAt;
    if (!grantedAt) {
      await block('INSS_CONTACT_RESTRICTED', { reason: 'MISSING_BENEFIT_GRANT_DATE' });
    } else {
      const allowedFrom = new Date(grantedAt.getTime() + 180 * DAY_MS);
      if (nowMs < allowedFrom.getTime()) {
        await block('INSS_CONTACT_RESTRICTED', { reason: 'WITHIN_180_DAYS_OF_GRANT', allowedFrom: allowedFrom.toISOString() });
      }
      // Inalterado com o legítimo interesse: beneficiário do INSS só com autorização dada DIRETAMENTE à empresa.
      if (consent?.sourceType !== 'DIRECT') {
        await block('INSS_CONTACT_RESTRICTED', {
          reason: 'CONSENT_NOT_DIRECT',
          sourceType: consent?.sourceType ?? null,
          legalBasis: legalBasis?.basis ?? null,
        });
      }
    }
  }

  // 5. Horário de contato (fuso do contato, senão do tenant).
  const hours = evaluateContactHours({
    now,
    timeZone: resolveTimeZone(contact.timezone, settings.timezone),
    hours: settings.contactHours,
    extraClosedDates: settings.extraClosedDates,
  });
  if (!hours.open) {
    await block('OUTSIDE_CONTACT_HOURS', {
      nextWindowAt: iso(hours.nextWindowAt),
      timeZone: hours.timeZone,
      closedReason: hours.closedReason,
    });
  }

  // 6. Frequência por contato (envios da empresa desde a última mensagem recebida, qualquer instância).
  const lastInboundAny = await prisma.message.findFirst({
    where: { tenantId, contactId, direction: 'INBOUND' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const unanswered = await prisma.outreachEvent.findMany({
    where: {
      tenantId,
      contactId,
      type: { in: ['FIRST_CONTACT_SENT', 'REENGAGEMENT_SENT'] },
      ...(lastInboundAny ? { createdAt: { gt: lastInboundAny.createdAt } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: { createdAt: true },
  });
  const frequency = evaluateContactFrequency({
    now,
    unansweredSends: (unanswered ?? []).map((event) => event.createdAt),
    limits,
  });
  if (!frequency.ok) {
    if (frequency.code === 'CONTACT_FOLLOW_UP_TOO_SOON') {
      await block('CONTACT_FOLLOW_UP_TOO_SOON', {
        retryAt: frequency.retryAt.toISOString(),
        unanswered: frequency.unansweredInCycle,
        // Intervalo efetivo do tenant (configurável): o web mostra este valor em vez de "72 h" fixo.
        followUpHours: limits.followUpHours,
      });
    } else {
      await block('CONTACT_COOLDOWN', { until: frequency.until.toISOString(), unanswered: frequency.unansweredInCycle });
    }
  }

  // Primeiro contato: relê restrição/cota no broker (timeout curto) antes das checagens do número.
  let brokerStateUnknown = false;
  if (isFirstContact) {
    const updatedAt = toDate(state.stateUpdatedAt);
    if (!updatedAt || nowMs - updatedAt.getTime() > BROKER_STATE_FRESH_MS) {
      const refreshed = await refreshInstanceStateFromBroker({
        tenantId,
        instanceId,
        brokerId: instance.brokerId,
        now,
        limits,
        ...(deps.brokerFetcher ? { fetcher: deps.brokerFetcher } : {}),
      });
      if (refreshed.ok) {
        state = refreshed.state;
      } else if (!state.stateUpdatedAt) {
        // Fail-closed: sem estado guardado e sem broker não há como saber se o número está restrito.
        brokerStateUnknown = true;
      }
    }
  }

  // 7. Bloqueio total do número (todos os envios).
  await checkHardStop();

  if (!isFirstContact) {
    return decision();
  }

  // 8. Pausa de primeiros contatos (restrição, 463, cota, saúde).
  if (brokerStateUnknown) {
    await block('NUMBER_RESTRICTED', { reason: 'BROKER_STATE_UNKNOWN', until: null });
  }
  const snapshot = await loadInstanceSnapshot({
    tenantId, instanceId, phoneNumber: instance.phoneNumber, state, settings, now, stampFirstConnection: true,
  });
  if (snapshot.health.pause) {
    const pausedUntil = toDate(state.pausedUntil);
    if (!pausedUntil || pausedUntil.getTime() < snapshot.health.pause.until.getTime()) {
      await persistHealthPause({
        tenantId,
        instanceId,
        reason: snapshot.health.pause.reason,
        until: snapshot.health.pause.until,
        details: {
          replyRate: snapshot.health.replyRate,
          possibleBlockRate: snapshot.health.possibleBlockRate,
          sample: snapshot.replies.sent,
          deliverySample: snapshot.delivery.sample,
        },
      }).catch((error) =>
        logger.error('outreach.health_pause.persist_failed', {
          tenantId,
          instanceId,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
  }
  const pause = resolveSnapshotPause(snapshot, settings, now);
  if (pause) {
    await block('NUMBER_RESTRICTED', { reason: pause.reason, until: iso(pause.until) });
  }

  // 9. Número novo demais.
  if (snapshot.newNumberUntil && snapshot.newNumberUntil > now) {
    await block('NUMBER_TOO_NEW', { until: snapshot.newNumberUntil.toISOString(), firstConnectedAt: iso(snapshot.firstConnectedAt) });
  }

  // 10. Orçamento diário.
  if (snapshot.firstContactsToday >= snapshot.dailyLimit) {
    await block('OUTREACH_DAILY_CAP_REACHED', {
      limit: snapshot.dailyLimit,
      used: snapshot.firstContactsToday,
      resetAt: snapshot.resetAt.toISOString(),
      factors: snapshot.budgetFactors,
    });
  }

  // 10b. Teto diário do tenant: soma dos primeiros contatos de TODOS os números (índice tenant/tipo/data).
  const tenantFirstContactsToday = await prisma.outreachEvent.count({
    where: { tenantId, type: 'FIRST_CONTACT_SENT', createdAt: { gte: snapshot.dayStart } },
  });
  if (tenantFirstContactsToday >= limits.tenantDailyCap) {
    await block('OUTREACH_TENANT_DAILY_CAP_REACHED', {
      limit: limits.tenantDailyCap,
      used: tenantFirstContactsToday,
      resetAt: snapshot.resetAt.toISOString(),
    });
  }

  // 11. Ritmo.
  const pacingMs = limits.pacingSeconds * 1000;
  if (snapshot.lastFirstContactAt && nowMs - snapshot.lastFirstContactAt.getTime() < pacingMs) {
    await block('OUTREACH_PACING', { retryAt: new Date(snapshot.lastFirstContactAt.getTime() + pacingMs).toISOString() });
  }

  // 12. Conteúdo da primeira mensagem.
  if (input.content) {
    const check = checkFirstMessageContent({ content: input.content, companyName: settings.identity.companyName });
    if (!check.compliant) {
      await block('FIRST_MESSAGE_NONCOMPLIANT', { missing: check.missing });
    }
  }

  // Reserva atômica da vez (ritmo + orçamento do número + teto do tenant) sob lock por instância e, dentro dele, lock
  // por tenant: envios concorrentes do mesmo número não passam juntos, e envios concorrentes de números diferentes
  // não estouram o teto do tenant. A reserva só acontece imediatamente antes da chamada ao transporte.
  if (phase === 'dispatch') {
    await reserveFirstContactSlot({
      tenantId,
      instanceId,
      now,
      dailyLimit: snapshot.dailyLimit,
      tenantDailyCap: limits.tenantDailyCap,
      budgetFactors: snapshot.budgetFactors,
      dayStart: snapshot.dayStart,
      resetAt: snapshot.resetAt,
      pacingMs,
      onBlock: block,
    });
    return { ...decision(), reserved: true, legalBasis };
  }

  return { ...decision(), legalBasis };
};

const tenantBudgetLockKey = (tenantId: string): string => `outreach:tenant-budget:${tenantId}`;

const reserveFirstContactSlot = async ({
  tenantId,
  instanceId,
  now,
  dailyLimit,
  tenantDailyCap,
  budgetFactors,
  dayStart,
  resetAt,
  pacingMs,
  onBlock,
}: {
  tenantId: string;
  instanceId: string;
  now: Date;
  dailyLimit: number;
  /** Teto de primeiros contatos/dia do tenant, somando todos os números. */
  tenantDailyCap: number;
  /** Mesmos `details.factors` da checagem 10 (o corpo do erro não muda conforme a fase). */
  budgetFactors: BudgetFactor[];
  dayStart: Date;
  resetAt: Date;
  pacingMs: number;
  onBlock: (code: OutreachErrorCode, details: Record<string, unknown>) => Promise<never>;
}): Promise<void> => {
  const outcome = await withInstanceLock(instanceId, async (tx) => {
    // Segundo lock, por tenant (sempre nesta ordem: instância → tenant): serializa a reserva entre os números do
    // tenant. Sem ele, dois números com o teto do tenant a um envio do fim passariam juntos.
    await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${tenantBudgetLockKey(tenantId)}))) AS l`;
    // Uma leitura para orçamento, teto do tenant e ritmo: primeiros contatos do TENANT desde o início do dia local OU
    // dentro do intervalo de ritmo (o anterior pode ser de ontem, segundos antes da meia-noite). São poucas linhas (o
    // teto do tenant é de até 80/dia) e a mais recente vem primeiro. Um primeiro contato mais antigo que isso não muda
    // nenhuma das decisões.
    const dayStartMs = dayStart.getTime();
    const floor = new Date(Math.min(dayStartMs, now.getTime() - pacingMs));
    const recent = await tx.outreachEvent.findMany({
      where: { tenantId, type: 'FIRST_CONTACT_SENT', createdAt: { gte: floor } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, instanceId: true },
    });
    const tenantEvents = recent ?? [];
    const events = tenantEvents.filter((event) => event.instanceId === instanceId);
    const used = events.filter((event) => event.createdAt.getTime() >= dayStartMs).length;
    if (used >= dailyLimit) {
      return { code: 'OUTREACH_DAILY_CAP_REACHED' as const, details: { limit: dailyLimit, used, resetAt: resetAt.toISOString(), factors: budgetFactors } };
    }
    const rows = (await tx.whatsAppInstance.findMany({ where: { tenantId }, select: { id: true, metadata: true } })) ?? [];

    // Teto do tenant: o que já saiu hoje + as vezes reservadas por OUTROS números cujo envio ainda está no
    // transporte (reserva de hoje, recente, sem FIRST_CONTACT_SENT posterior). A deste número é a que está em jogo.
    const sentToday = tenantEvents.filter((event) => event.createdAt.getTime() >= dayStartMs).length;
    const lastSentByInstance = new Map<string, number>();
    for (const event of tenantEvents) {
      if (event.instanceId && !lastSentByInstance.has(event.instanceId)) {
        lastSentByInstance.set(event.instanceId, event.createdAt.getTime());
      }
    }
    const inFlight = rows.filter((other) => {
      if (other.id === instanceId) return false;
      const reserved = toDate(parseInstanceOutreachState(other.metadata).lastFirstContactAt)?.getTime();
      if (reserved === undefined || reserved < dayStartMs || now.getTime() - reserved >= TENANT_RESERVATION_PENDING_MS) return false;
      return (lastSentByInstance.get(other.id) ?? 0) < reserved;
    }).length;
    if (sentToday + inFlight >= tenantDailyCap) {
      return {
        code: 'OUTREACH_TENANT_DAILY_CAP_REACHED' as const,
        details: { limit: tenantDailyCap, used: sentToday + inFlight, resetAt: resetAt.toISOString() },
      };
    }

    const row = rows.find((candidate) => candidate.id === instanceId);
    const reservedAt = toDate(parseInstanceOutreachState(row?.metadata).lastFirstContactAt);
    const last = [events[0]?.createdAt ?? null, reservedAt].reduce<Date | null>(
      (best, date) => (date && (!best || date > best) ? date : best),
      null
    );
    if (last && now.getTime() - last.getTime() < pacingMs) {
      return { code: 'OUTREACH_PACING' as const, details: { retryAt: new Date(last.getTime() + pacingMs).toISOString() } };
    }
    await patchInstanceOutreachState(tx, tenantId, instanceId, { lastFirstContactAt: now.toISOString() });
    return null;
  });
  if (outcome) {
    await onBlock(outcome.code, outcome.details);
  }
};

/* ------------------------------------------------------------------------------------------------
 * Depois do transporte
 * ---------------------------------------------------------------------------------------------- */

/**
 * Registra FIRST_CONTACT_SENT / REENGAGEMENT_SENT depois que o transporte aceitou a mensagem. `uncertain` = o broker
 * não respondeu (5xx/timeout) e a mensagem ficou PENDING para conciliação: conta assim mesmo, porque pode ter sido
 * entregue (é o lado conservador para orçamento e frequência).
 */
export const recordOutreachSendOutcome = async ({
  decision,
  messageId,
  uncertain = false,
}: {
  decision: SendPolicyDecision | null;
  messageId: string;
  uncertain?: boolean;
}): Promise<void> => {
  if (!decision || decision.kind === 'REPLY') return;
  await recordOutreachEventWithRetry({
    tenantId: decision.tenantId,
    type: decision.kind === 'FIRST_CONTACT' ? 'FIRST_CONTACT_SENT' : 'REENGAGEMENT_SENT',
    contactId: decision.contactId,
    instanceId: decision.instanceId,
    messageId,
    details: {
      ...(uncertain ? { uncertain: true } : {}),
      // Qual base legal liberou o primeiro contato e a referência do parecer (legítimo interesse). Sem dado pessoal.
      ...firstContactAuthorizationDetails(decision),
    },
  });
  // Retorno para o Margens: só o que o transporte ACEITOU (resultado incerto fica de fora). Não lança.
  if (!uncertain) {
    await emitOutreachSent({ tenantId: decision.tenantId, contactId: decision.contactId, kind: decision.kind, messageId });
  }
};

const firstContactAuthorizationDetails = (decision: SendPolicyDecision) => {
  const authorization = decision.legalBasis;
  if (decision.kind !== 'FIRST_CONTACT' || !authorization) return {};
  if (authorization.basis === 'KITVOX_AUTHORIZATION') {
    return {
      legalBasis: authorization.basis,
      kitvoxCredentialId: authorization.credentialId,
      kitvoxEventKey: authorization.eventKey,
    };
  }
  return {
    legalBasis: authorization.basis,
    legalBasisRecordId: authorization.recordId,
    ...(authorization.basis === 'LEGITIMATE_INTEREST' ? { legalOpinionReference: authorization.reference } : {}),
  };
};

/** INVALID_TO num primeiro contato → supressão INVALID_NUMBER (não insistir em número inexistente). */
export const recordOutreachSendFailure = async ({
  decision,
  errorCode,
}: {
  decision: SendPolicyDecision | null;
  errorCode: string | null | undefined;
}): Promise<void> => {
  if (!decision || decision.kind !== 'FIRST_CONTACT' || !decision.phone) return;
  if ((errorCode ?? '').toUpperCase() !== 'INVALID_TO') return;
  try {
    const suppression = await addSuppression({
      tenantId: decision.tenantId,
      phone: decision.phone,
      reason: 'INVALID_NUMBER',
      source: 'broker:INVALID_TO',
      contactId: decision.contactId,
      instanceId: decision.instanceId,
    });
    if (suppression) {
      // Retorno para o Margens: o número não existe no WhatsApp (só o final do telefone vai no evento). Não lança.
      await emitNumberNotOnWhatsApp({
        tenantId: decision.tenantId,
        contactId: decision.contactId,
        phone: decision.phone,
        ref: `suppression:${suppression.entry.id}`,
      });
    }
  } catch (error) {
    logger.error('outreach.invalid_number.suppression_failed', {
      tenantId: decision.tenantId,
      contactId: decision.contactId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

export type { InstanceOutreachState };

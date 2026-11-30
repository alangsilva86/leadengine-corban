import type { Lead, Prisma } from '@prisma/client';

import { logger } from '../../../config/logger';
import { prisma } from '../../../lib/prisma';
import { phoneVariants } from '../../outreach/consent';
import { fingerprintPhone } from '../../outreach/phone-hash';
import type { CreditSimulationSummary, LeadEngineStage, LossReasonCode, MarginProduct } from './contract';
import { MARGENS_PROVIDER } from './credentials';
import {
  emitContactFeedback,
  emitContactFeedbackInTransaction,
  loadMargensVinculoIds,
  type FeedbackDraft,
} from './feedback';

/**
 * Onde cada fato do atendimento vira evento da fila de retorno (feedback.ts). Regras comuns:
 *   * só contato com vínculo vindo do Margens gera evento, sempre com os `vinculoIds` daquele contato;
 *   * nenhum emissor lança: falha é registrada (feedback.ts) e o fluxo principal segue;
 *   * o payload só leva o que o contrato pede — do telefone, no máximo os 4 últimos dígitos.
 */

const DAY_MS = 86_400_000;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/* ---------------------------------------------------------------- outreach.sent */

/** Primeiro contato ou reengajamento ACEITO pelo transporte (envio com resultado incerto não entra). */
export const emitOutreachSent = ({
  tenantId,
  contactId,
  kind,
  messageId,
}: {
  tenantId: string;
  contactId: string;
  kind: 'FIRST_CONTACT' | 'REENGAGEMENT';
  messageId: string;
}): Promise<number> =>
  emitContactFeedback({
    tenantId,
    contactId,
    drafts: [{ type: 'outreach.sent', data: { channel: 'WHATSAPP', kind }, ref: `message:${messageId}` }],
  });

/* ---------------------------------------------------------------- contact.replied */

export const REPLIED_WINDOW_MS = DAY_MS;

/** A pessoa respondeu. Sem inundar: no máximo um evento por contato a cada 24 h. */
export const emitContactReplied = async ({
  tenantId,
  contactId,
  messageId,
  now = new Date(),
}: {
  tenantId: string;
  contactId: string;
  messageId: string;
  now?: Date;
}): Promise<number> => {
  try {
    const vinculoIds = await loadMargensVinculoIds(prisma, tenantId, contactId);
    if (vinculoIds.length === 0) {
      return 0;
    }
    const recent = await prisma.integrationFeedbackEvent.findFirst({
      where: {
        tenantId,
        provider: MARGENS_PROVIDER,
        contactId,
        type: 'contact.replied',
        occurredAt: { gt: new Date(now.getTime() - REPLIED_WINDOW_MS) },
      },
      select: { id: true },
    });
    if (recent) {
      return 0;
    }
  } catch (error) {
    logger.error('integrations.margens.feedback.emit_failed', {
      alert: true,
      tenantId,
      contactId,
      types: ['contact.replied'],
      error: errorMessage(error),
    });
    return 0;
  }
  return emitContactFeedback({
    tenantId,
    contactId,
    drafts: [{ type: 'contact.replied', data: { channel: 'WHATSAPP' }, ref: `message:${messageId}`, occurredAt: now }],
    now,
  });
};

/* ---------------------------------------------------------------- contact.opted_out */

const findContactIdsByPhone = async (tenantId: string, phone: string | null | undefined): Promise<string[]> => {
  const fingerprint = fingerprintPhone(phone);
  if (!fingerprint) {
    return [];
  }
  const variants = phoneVariants(fingerprint.digits);
  const [contacts, phones] = await Promise.all([
    prisma.contact.findMany({ where: { tenantId, primaryPhone: { in: variants } }, select: { id: true } }),
    prisma.contactPhone.findMany({ where: { tenantId, phoneNumber: { in: variants } }, select: { contactId: true } }),
  ]);
  return [...(contacts ?? []).map((row) => row.id), ...(phones ?? []).map((row) => row.contactId)];
};

/**
 * Pedido de saída recebido pelo LeadEngine (mensagem "SAIR", ou registrado pelo operador) e denúncia. Vale para a
 * pessoa: alcança o contato informado e os demais contatos do tenant com o mesmo telefone, cada um com os seus
 * vínculos.
 *
 * NÃO é chamado quando a supressão veio do próprio Margens (`vinculo.suppressed`, apply-suppressed.ts): devolver ao
 * Margens o que ele acabou de informar seria eco.
 */
export const emitContactOptedOut = async ({
  tenantId,
  reason,
  contactId,
  phone,
  ref,
}: {
  tenantId: string;
  reason: 'OPT_OUT' | 'COMPLAINT';
  contactId?: string | null;
  phone?: string | null;
  /** Fato de origem (entrada de supressão ou mensagem): reprocessar o mesmo fato não repete o evento. */
  ref: string;
}): Promise<number> => {
  let contactIds: string[];
  try {
    contactIds = [...new Set([...(contactId ? [contactId] : []), ...(await findContactIdsByPhone(tenantId, phone))])];
  } catch (error) {
    logger.error('integrations.margens.feedback.emit_failed', {
      alert: true,
      tenantId,
      contactId: contactId ?? null,
      types: ['contact.opted_out'],
      error: errorMessage(error),
    });
    return 0;
  }
  let emitted = 0;
  for (const id of contactIds) {
    emitted += await emitContactFeedback({
      tenantId,
      contactId: id,
      drafts: [{ type: 'contact.opted_out', data: { reason }, ref: `${ref}:${id}` }],
    });
  }
  return emitted;
};

/* ---------------------------------------------------------------- contact.invalid_number */

/** O número não existe no WhatsApp (o transporte recusou o primeiro contato com INVALID_TO). */
export const emitNumberNotOnWhatsApp = async ({
  tenantId,
  contactId,
  phone,
  ref,
}: {
  tenantId: string;
  contactId: string;
  phone: string | null;
  ref: string;
}): Promise<number> => {
  const last4 = fingerprintPhone(phone)?.last4;
  if (!last4) {
    return 0;
  }
  return emitContactFeedback({
    tenantId,
    contactId,
    drafts: [{ type: 'contact.invalid_number', data: { reason: 'NOT_ON_WHATSAPP', phoneLast4: last4 }, ref }],
  });
};

/* ---------------------------------------------------------------- lead.stage_changed / deal.won */

const normalizeProduct = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const MARGIN_PRODUCT_LABELS: Record<MarginProduct, string> = {
  PAYROLL_LOAN: 'Empréstimo consignado',
  CREDIT_CARD: 'Cartão consignado',
  BENEFIT: 'Cartão benefício',
  BENEFIT_PURCHASE: 'Cartão benefício (compras)',
  BENEFIT_WITHDRAWAL: 'Cartão benefício (saque)',
  EVENTUAL: 'Margem eventual',
};

const MARGIN_PRODUCT_BY_TEXT = new Map<string, MarginProduct>(
  (Object.entries(MARGIN_PRODUCT_LABELS) as [MarginProduct, string][]).flatMap(([product, label]) => [
    [normalizeProduct(product), product],
    [normalizeProduct(label), product],
  ])
);

/**
 * `Lead.dealProduct` é texto livre do operador; o contrato pede um `MarginProduct`. Só vai no evento quando o texto é
 * o código ou o rótulo exato de um produto — na dúvida o campo é omitido (ele é opcional), nunca chutado.
 */
export const toMarginProduct = (value: string | null | undefined): MarginProduct | null =>
  typeof value === 'string' ? MARGIN_PRODUCT_BY_TEXT.get(normalizeProduct(value)) ?? null : null;

type DealFields = Pick<Lead, 'dealProduct' | 'dealInstallmentCents' | 'dealReleasedCents' | 'dealTermMonths' | 'dealBank'>;

/** `deal.won`: só os campos do negócio que existirem (PATCH /api/leads/:id/deal). */
export const buildDealWonData = (lead: DealFields, closedAt: Date) => {
  const product = toMarginProduct(lead.dealProduct);
  const bank = lead.dealBank?.trim();
  return {
    ...(product ? { product } : {}),
    ...(typeof lead.dealInstallmentCents === 'number' ? { installmentCents: lead.dealInstallmentCents } : {}),
    ...(typeof lead.dealTermMonths === 'number' ? { termMonths: lead.dealTermMonths } : {}),
    ...(typeof lead.dealReleasedCents === 'number' ? { releasedCents: lead.dealReleasedCents } : {}),
    ...(bank ? { bank: bank.slice(0, 120) } : {}),
    closedAt: closedAt.toISOString(),
  };
};

/** `contact.invalid_number` WRONG_PERSON, quando a perda é por número errado. Precisa do final do telefone. */
const wrongPersonDraft = async (tx: Prisma.TransactionClient, tenantId: string, contactId: string, ref: string): Promise<FeedbackDraft | null> => {
  const contact = await tx.contact.findFirst({ where: { id: contactId, tenantId }, select: { primaryPhone: true } });
  const last4 = fingerprintPhone(contact?.primaryPhone)?.last4;
  return last4 ? { type: 'contact.invalid_number', data: { reason: 'WRONG_PERSON', phoneLast4: last4 }, ref } : null;
};

/**
 * Mudança de etapa do lead, na transação que a grava (lead-stage-service.ts). Junto com `lead.stage_changed` saem,
 * quando é o caso: `deal.won` (chegou em `ganho`) e `contact.invalid_number` (perdido por número errado).
 */
export const emitLeadStageChanged = async (
  tx: Prisma.TransactionClient,
  {
    tenantId,
    lead,
    from,
    to,
    lossReason,
    activityId,
    occurredAt,
  }: {
    tenantId: string;
    lead: Pick<Lead, 'id' | 'contactId'> & DealFields;
    from: LeadEngineStage | null;
    to: LeadEngineStage;
    lossReason: LossReasonCode | null;
    activityId: string;
    occurredAt: Date;
  }
): Promise<number> => {
  try {
    // Contato fora da integração (o caso comum): uma leitura e sai, sem montar nada.
    if ((await loadMargensVinculoIds(tx, tenantId, lead.contactId)).length === 0) {
      return 0;
    }
    const ref = `activity:${activityId}`;
    const drafts: FeedbackDraft[] = [
      {
        type: 'lead.stage_changed',
        data: { from, to, ...(to === 'perdido' && lossReason ? { lossReason } : {}) },
        ref,
        occurredAt,
      },
    ];
    if (to === 'ganho') {
      drafts.push({ type: 'deal.won', data: buildDealWonData(lead, occurredAt), ref, occurredAt });
    }
    if (to === 'perdido' && lossReason === 'numero_errado') {
      const draft = await wrongPersonDraft(tx, tenantId, lead.contactId, ref);
      if (draft) drafts.push({ ...draft, occurredAt });
    }
    return await emitContactFeedbackInTransaction(tx, { tenantId, contactId: lead.contactId, drafts, now: occurredAt });
  } catch (error) {
    logger.error('integrations.margens.feedback.emit_failed', {
      alert: true,
      tenantId,
      contactId: lead.contactId,
      types: ['lead.stage_changed'],
      error: errorMessage(error),
      inTransaction: true,
    });
    return 0;
  }
};

/**
 * O motivo de perda chegou DEPOIS da mudança de etapa (o Inbox move o lead para `perdido` e só então fecha a
 * conversa com o motivo). Se o `lead.stage_changed` daquela mudança ainda não foi numerado — o Margens ainda não o
 * buscou —, o motivo entra nele; senão sai um novo `lead.stage_changed` para `perdido`, agora com `lossReason`.
 */
export const emitLossReasonRecorded = async (
  tx: Prisma.TransactionClient,
  {
    tenantId,
    contactId,
    from,
    lossReason,
    activityId,
    now,
  }: {
    tenantId: string;
    contactId: string;
    from: LeadEngineStage | null;
    lossReason: LossReasonCode;
    /** Atividade STATUS_CHANGED da ida para `perdido` (ou o id do lead, se não houver). */
    activityId: string;
    now: Date;
  }
): Promise<number> => {
  try {
    if ((await loadMargensVinculoIds(tx, tenantId, contactId)).length === 0) {
      return 0;
    }
    const ref = `activity:${activityId}`;
    const drafts: FeedbackDraft[] = [];

    const original = await tx.integrationFeedbackEvent.findFirst({
      where: { tenantId, provider: MARGENS_PROVIDER, type: 'lead.stage_changed', ref, seq: null },
      select: { id: true, payload: true },
    });
    const payload = original?.payload;
    const merged =
      original && payload && typeof payload === 'object' && !Array.isArray(payload)
        ? await tx.integrationFeedbackEvent.updateMany({
            // `seq: null` de novo: se a leitura da fila numerou a linha nesse meio-tempo, nada é alterado.
            where: { id: original.id, tenantId, seq: null },
            data: { payload: { ...payload, lossReason } as Prisma.InputJsonValue },
          })
        : { count: 0 };
    if (merged.count === 0) {
      drafts.push({ type: 'lead.stage_changed', data: { from, to: 'perdido', lossReason }, ref: `${ref}:loss-reason`, occurredAt: now });
    }
    if (lossReason === 'numero_errado') {
      const draft = await wrongPersonDraft(tx, tenantId, contactId, ref);
      if (draft) drafts.push({ ...draft, occurredAt: now });
    }
    return merged.count + (await emitContactFeedbackInTransaction(tx, { tenantId, contactId, drafts, now }));
  } catch (error) {
    logger.error('integrations.margens.feedback.emit_failed', {
      alert: true,
      tenantId,
      contactId,
      types: ['lead.stage_changed'],
      error: errorMessage(error),
      inTransaction: true,
    });
    return 0;
  }
};

/* ---------------------------------------------------------------- simulation.created */

/**
 * Simulação de crédito gravada (services/simulations/credit-simulations.ts), na transação que a cria. É um fato do
 * VÍNCULO simulado: só o id dele no Margens vai em `vinculoIds`, nunca os outros vínculos do contato. Vínculo que
 * não veio do Margens não gera evento. Como os demais emissores, não lança: se a fila não puder ser gravada, a
 * simulação fica salva e a falha é registrada.
 */
export const emitSimulationCreated = async (
  tx: Prisma.TransactionClient,
  {
    tenantId,
    contactId,
    vinculo,
    simulation,
    occurredAt,
  }: {
    tenantId: string;
    contactId: string;
    vinculo: { source: string; externalId: string };
    simulation: {
      id: string;
      product: MarginProduct;
      installmentCents: number;
      termMonths: number;
      monthlyRateBps: number;
      releasedCents: number;
      bank?: string | null;
      marginAvailability?: CreditSimulationSummary['marginAvailability'];
    };
    occurredAt: Date;
  }
): Promise<number> => {
  if (vinculo.source !== MARGENS_PROVIDER || !vinculo.externalId) {
    return 0;
  }
  const bank = simulation.bank?.trim();
  const summary: CreditSimulationSummary = {
    simulationId: simulation.id,
    product: simulation.product,
    installmentCents: simulation.installmentCents,
    termMonths: simulation.termMonths,
    monthlyRateBps: simulation.monthlyRateBps,
    releasedCents: simulation.releasedCents,
    ...(simulation.marginAvailability ? { marginAvailability: simulation.marginAvailability } : {}),
    ...(bank ? { bank: bank.slice(0, 120) } : {}),
  };
  return emitContactFeedbackInTransaction(tx, {
    tenantId,
    contactId,
    vinculoIds: [vinculo.externalId],
    drafts: [{ type: 'simulation.created', data: { simulation: summary }, ref: `simulation:${simulation.id}`, occurredAt }],
    now: occurredAt,
  });
};

import type { MetaLeadForm, Prisma } from '@prisma/client';

import { asOwnerStrategy } from './forms';

type Tx = Prisma.TransactionClient;

/**
 * Dono de um lead novo do Lead Ads (contato existente mantém o dele — quem chama decide):
 *   ROUND_ROBIN  rodízio entre os usuários ativos da fila do formulário (ou da fila da Página); o cursor fica em
 *                integration_states (`meta.leads.rr.<formId>`), lido e gravado na transação do lead (com o lock do
 *                tenant, dois leads simultâneos não caem na mesma pessoa);
 *   FIXED        o usuário escolhido, se ainda ativo no tenant;
 *   UNASSIGNED   sem dono.
 * Sem ninguém elegível → sem dono (o lead nunca é descartado).
 */

export const roundRobinStateKey = (formId: string) => `meta.leads.rr.${formId}`;

export type OwnerDecision = { userId: string | null; strategy: string; reason: 'FIXED' | 'ROUND_ROBIN' | 'UNASSIGNED' | 'NO_ELIGIBLE_USER' };

const readLastUserId = (value: unknown): string | null =>
  value && typeof value === 'object' && typeof (value as { lastUserId?: unknown }).lastUserId === 'string'
    ? (value as { lastUserId: string }).lastUserId
    : null;

/** Próximo da lista (ordenada por id) depois de `lastUserId`; volta ao começo no fim. */
export const pickNextInRotation = (userIds: readonly string[], lastUserId: string | null): string | null => {
  if (userIds.length === 0) return null;
  const sorted = [...userIds].sort();
  if (!lastUserId) return sorted[0]!;
  return sorted.find((id) => id > lastUserId) ?? sorted[0]!;
};

export const resolveLeadOwner = async (
  tx: Tx,
  form: Pick<MetaLeadForm, 'tenantId' | 'formId' | 'ownerStrategy' | 'ownerId' | 'queueId'>,
  fallbackQueueId: string | null
): Promise<OwnerDecision> => {
  const strategy = asOwnerStrategy(form.ownerStrategy);
  if (strategy === 'UNASSIGNED') return { userId: null, strategy, reason: 'UNASSIGNED' };

  if (strategy === 'FIXED') {
    if (!form.ownerId) return { userId: null, strategy, reason: 'NO_ELIGIBLE_USER' };
    const user = await tx.user.findFirst({ where: { id: form.ownerId, tenantId: form.tenantId, isActive: true }, select: { id: true } });
    return user ? { userId: user.id, strategy, reason: 'FIXED' } : { userId: null, strategy, reason: 'NO_ELIGIBLE_USER' };
  }

  const queueId = form.queueId ?? fallbackQueueId;
  if (!queueId) return { userId: null, strategy, reason: 'NO_ELIGIBLE_USER' };
  const members = await tx.userQueue.findMany({ where: { queueId }, select: { userId: true } });
  const memberIds = [...new Set((members ?? []).map((member) => member.userId))];
  if (memberIds.length === 0) return { userId: null, strategy, reason: 'NO_ELIGIBLE_USER' };
  const users = await tx.user.findMany({
    where: { id: { in: memberIds }, tenantId: form.tenantId, isActive: true },
    select: { id: true },
  });
  const key = roundRobinStateKey(form.formId);
  const state = await tx.integrationState.findUnique({ where: { key } });
  const next = pickNextInRotation(
    (users ?? []).map((user) => user.id),
    readLastUserId(state?.value)
  );
  if (!next) return { userId: null, strategy, reason: 'NO_ELIGIBLE_USER' };
  await tx.integrationState.upsert({
    where: { key },
    create: { key, value: { lastUserId: next } },
    update: { value: { lastUserId: next } },
  });
  return { userId: next, strategy, reason: 'ROUND_ROBIN' };
};

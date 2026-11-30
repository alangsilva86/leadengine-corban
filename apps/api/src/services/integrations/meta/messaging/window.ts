/**
 * Janela de resposta do Messenger/Instagram (docs/meta-channels.md § 2.10 e § 5.3).
 *
 *   OPEN         até 24h depois da última mensagem do cliente; quando a conversa veio de anúncio (referral de
 *                origem ADS), até 7 dias depois do clique no anúncio (o que fechar por último)
 *   HUMAN_AGENT  depois disso, até 7 dias da última mensagem do cliente, só com META_HUMAN_AGENT_ENABLED e só para
 *                resposta digitada por uma pessoa (tag HUMAN_AGENT)
 *   CLOSED       fora disso; nunca iniciamos conversa nesses canais
 */

export type MetaMessagingChannel = 'MESSENGER' | 'INSTAGRAM';
export type MetaWindowState = 'OPEN' | 'HUMAN_AGENT' | 'CLOSED';

export type MetaWindowView = {
  channel: MetaMessagingChannel;
  state: MetaWindowState;
  standardWindowHours: 24 | 168;
  lastInboundAt: string | null;
  closesAt: string | null;
  humanAgentUntil: string | null;
  canSend: boolean;
  reason: string | null;
};

const HOUR_MS = 60 * 60 * 1000;
export const META_STANDARD_WINDOW_HOURS = 24;
export const META_AD_WINDOW_HOURS = 168;
export const META_HUMAN_AGENT_HOURS = 168;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** A conversa veio de anúncio (Click-to-Messenger / Click-to-Direct)? */
export const isAdReferral = (referral: unknown): boolean =>
  isRecord(referral) && typeof referral['source'] === 'string' && referral['source'].toUpperCase() === 'ADS';

const formatDate = (date: Date) =>
  new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' }).format(date);

const channelLabel = (channel: MetaMessagingChannel) => (channel === 'INSTAGRAM' ? 'Instagram' : 'Messenger');

export const computeMetaWindow = ({
  channel,
  lastInboundAt,
  referral,
  referralAt,
  humanAgentEnabled,
  now = new Date(),
}: {
  channel: MetaMessagingChannel;
  lastInboundAt: Date | null;
  referral?: unknown;
  referralAt?: Date | null;
  humanAgentEnabled: boolean;
  now?: Date;
}): MetaWindowView => {
  const nowMs = now.getTime();
  const adClickMs = isAdReferral(referral) && referralAt ? referralAt.getTime() : null;
  const adWindowActive = adClickMs !== null && nowMs - adClickMs <= META_AD_WINDOW_HOURS * HOUR_MS;
  const standardWindowHours = adWindowActive ? META_AD_WINDOW_HOURS : META_STANDARD_WINDOW_HOURS;

  if (!lastInboundAt) {
    return {
      channel,
      state: 'CLOSED',
      standardWindowHours,
      lastInboundAt: null,
      closesAt: null,
      humanAgentUntil: null,
      canSend: false,
      reason: `O cliente ainda não mandou mensagem por este ${channelLabel(channel)}. Só dá para responder depois que ele escrever.`,
    };
  }

  const lastMs = lastInboundAt.getTime();
  const closesMs = Math.max(
    lastMs + META_STANDARD_WINDOW_HOURS * HOUR_MS,
    adWindowActive && adClickMs !== null ? adClickMs + META_AD_WINDOW_HOURS * HOUR_MS : 0
  );
  const humanAgentMs = humanAgentEnabled ? lastMs + META_HUMAN_AGENT_HOURS * HOUR_MS : null;
  const base = {
    channel,
    standardWindowHours,
    lastInboundAt: lastInboundAt.toISOString(),
    closesAt: new Date(closesMs).toISOString(),
    humanAgentUntil: humanAgentMs !== null ? new Date(humanAgentMs).toISOString() : null,
  } as const;

  if (nowMs < closesMs) return { ...base, state: 'OPEN', canSend: true, reason: null };

  if (humanAgentMs !== null && nowMs < humanAgentMs) {
    return {
      ...base,
      state: 'HUMAN_AGENT',
      canSend: true,
      reason: `A janela de ${standardWindowHours === META_AD_WINDOW_HOURS ? '7 dias' : '24 horas'} fechou. Só respostas manuais até ${formatDate(new Date(humanAgentMs))}.`,
    };
  }

  return {
    ...base,
    state: 'CLOSED',
    canSend: false,
    reason: `A janela de resposta desta conversa fechou. Você poderá responder quando o cliente escrever de novo pelo ${channelLabel(channel)}.`,
  };
};

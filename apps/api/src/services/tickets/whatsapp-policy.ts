import {
  evaluateSendPolicy,
  type KitvoxAuthorization,
  type PolicyContact,
  type PolicyDependencies,
  type PolicyPhase,
  type PolicyPurpose,
  type SendPolicyDecision,
} from '../outreach/policy';
import type { OutboundContentSummary } from '../outreach/content';

/**
 * Política de envio WhatsApp (ponto único: send-message.ts). Com `tenants.settings.outreach.enabled` ausente/false
 * reproduz a regra anterior — só respostas a um INBOUND do contato no mesmo ticket + instância nas últimas 24 h —
 * agora com o código OUTREACH_DISABLED (mesma mensagem). Opt-out/supressão e bloqueios totais do número valem
 * sempre. Regras completas: services/outreach/policy.ts e docs/outreach-guardrails.md.
 */
export const assertWhatsAppSendAllowed = async (
  {
    tenantId,
    ticketId,
    contactId,
    instanceId,
    phase,
    content,
    purpose,
    kitvoxAuthorization,
    contact,
    now,
  }: {
    tenantId: string;
    ticketId: string | null;
    contactId: string;
    instanceId: string | null;
    phase?: PolicyPhase;
    content?: OutboundContentSummary | null;
    purpose?: PolicyPurpose;
    kitvoxAuthorization?: KitvoxAuthorization;
    /** Contato já lido neste envio (evita reler a mesma linha na fase de despacho). */
    contact?: PolicyContact | null;
    now?: Date;
  },
  deps: PolicyDependencies = {}
): Promise<SendPolicyDecision> =>
  evaluateSendPolicy(
    {
      tenantId,
      ticketId,
      contactId,
      instanceId,
      ...(phase ? { phase } : {}),
      ...(content ? { content } : {}),
      ...(purpose ? { purpose } : {}),
      ...(kitvoxAuthorization ? { kitvoxAuthorization } : {}),
      ...(contact ? { contact } : {}),
      ...(now ? { now } : {}),
    },
    deps
  );

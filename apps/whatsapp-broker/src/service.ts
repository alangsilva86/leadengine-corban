import type { NewChatCapStatus } from './instances/account-signals.js';
import type { MediaDownloadResult } from './media/download.js';
import type { SessionErrorCode, SessionStatus } from './instances/session.js';

/**
 * Instância como a API espera: objeto PLANO. A API varre o JSON e trata qualquer objeto com `id`, `status`,
 * `metadata`… como instância, e lê `code` como QR — então nada aninhado e nenhuma chave `code`.
 */
export type InstanceView = {
  id: string;
  instanceId: string;
  name: string;
  tenantId: string;
  status: SessionStatus;
  connected: boolean;
  phoneNumber: string | null;
  jid: string | null;
  /** `data:image/png;base64,…` (serve para o <img> do web e para a rota /qr.png da API). */
  qr: string | null;
  /** ISO 8601 (o web faz Date.parse). */
  qrExpiresAt: string | null;
  createdAt: string;
  lastActivity: string | null;
  /** Motivo da última queda (diagnóstico; a API ignora). */
  lastDisconnect: string | null;
  /**
   * Código acionável da última falha, ex.: PASSKEY_REQUIRED, LOGGED_OUT, QR_EXPIRED. TEMPORARILY_BANNED (402),
   * LOCKED (403) e BANNED (406) bloqueiam a conta: o broker não reconecta sozinho.
   */
  lastError: SessionErrorCode | null;
  /** Restrição de novos contatos do WhatsApp (reachout timelock; o erro 463 nos acks é o sintoma). */
  restrictionActive: boolean;
  /** ISO. Sem expiração informada pelo servidor: agora + 60 s (como o WhatsApp Web). */
  restrictionEndsAt: string | null;
  /** `enforcementType` do WhatsApp, ex.: DEFAULT, BIZ_QUALITY. */
  restrictionType: string | null;
  /** Cota de conversas novas: NONE | FIRST_WARNING | SECOND_WARNING | CAPPED (null = nunca informada). */
  newChatCapStatus: NewChatCapStatus | null;
  newChatQuotaTotal: number | null;
  newChatQuotaUsed: number | null;
  /** ISO do fim do ciclo da cota. */
  newChatCycleEndsAt: string | null;
  /** `code` do nó de falha no login (402: 101–106). */
  banReasonCode: number | null;
  /** ISO do fim do banimento temporário (402 + `expire`). */
  banEndsAt: string | null;
  /**
   * ISO da primeira conexão destas credenciais (persistido; zerado em logout/wipe/troca de credenciais). A API aceita
   * o valor como verdade: nunca sobrevive a um novo vínculo (ver WhatsAppSession.recordFirstConnection).
   */
  firstConnectedAt: string | null;
};

/** Campos do webhook WHATSAPP_INSTANCE_STATE (todos planos; o evento leva também `timestamp`). */
export const INSTANCE_STATE_KEYS = [
  'restrictionActive',
  'restrictionEndsAt',
  'restrictionType',
  'newChatCapStatus',
  'newChatQuotaTotal',
  'newChatQuotaUsed',
  'newChatCycleEndsAt',
  'banReasonCode',
  'banEndsAt',
  'firstConnectedAt',
  'lastError',
  'status',
  'connected',
  // A API compara com o número guardado: troca de número = rampa e "número novo" recomeçam (instance-state.ts).
  'phoneNumber',
] as const satisfies readonly (keyof InstanceView)[];

export type InstanceStatePayload = Pick<InstanceView, (typeof INSTANCE_STATE_KEYS)[number]>;

/** Corpo de GET /instances/:id/qr.png e /status. */
export type QrStatusView = InstanceView & { qrCode: string | null; expiresAt: string | null };

/** Resposta de envio: `id` é o key.id do WhatsApp (usado nos acks); nunca ecoa o externalId da API. */
export type SendResult = { id: string; messageId: string; status: 'SENT'; timestamp: string };

export type CreateInstanceInput = {
  id: string;
  name: string;
  tenantId: string;
  webhookUrl: string | null;
};

export type SendKind = 'text' | 'media';

export interface BrokerService {
  list(tenantId?: string | null): InstanceView[];
  get(id: string): InstanceView | null;
  create(input: CreateInstanceInput): Promise<{ created: boolean; instance: InstanceView }>;
  /** Estado + QR; inicia a sessão sob demanda quando ela não está rodando nem conectada. */
  qrStatus(id: string): Promise<QrStatusView>;
  logout(id: string): Promise<void>;
  wipe(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  send(
    id: string,
    body: Record<string, unknown>,
    options: { kind: SendKind; idempotencyKey?: string | null },
  ): Promise<{ result: SendResult; replayed: boolean }>;
  downloadMedia(id: string, body: Record<string, unknown>): Promise<MediaDownloadResult>;
  pair(id: string, phoneNumber: string): Promise<{ pairingCode: string }>;
}

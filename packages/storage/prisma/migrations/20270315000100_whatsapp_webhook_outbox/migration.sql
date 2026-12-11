-- Fila do webhook da URA: mensagens aceitas que esperam a vez de sair (ritmo, horário, teto diário, número desconectado).
CREATE TABLE "whatsapp_webhook_outbox" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "whatsapp_webhook_outbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "whatsapp_webhook_outbox_credentialId_fkey"
        FOREIGN KEY ("credentialId") REFERENCES "whatsapp_webhook_credentials" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "whatsapp_webhook_outbox_instanceId_eventKey_key"
    ON "whatsapp_webhook_outbox" ("instanceId", "eventKey");

CREATE INDEX "whatsapp_webhook_outbox_status_nextAttemptAt_idx"
    ON "whatsapp_webhook_outbox" ("status", "nextAttemptAt");

CREATE INDEX "whatsapp_webhook_outbox_instanceId_status_priority_createdAt_idx"
    ON "whatsapp_webhook_outbox" ("instanceId", "status", "priority", "createdAt");

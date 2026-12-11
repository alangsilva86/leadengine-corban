CREATE TABLE "whatsapp_webhook_credentials" (
    "id" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "whatsapp_webhook_credentials_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "whatsapp_webhook_credentials_instanceId_fkey"
        FOREIGN KEY ("instanceId") REFERENCES "whatsapp_instances" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "whatsapp_webhook_credentials_instanceId_key"
    ON "whatsapp_webhook_credentials" ("instanceId");

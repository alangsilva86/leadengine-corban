ALTER TABLE "voximplant_connections"
    ADD COLUMN "callsSyncedThrough" TIMESTAMP(3),
    ADD COLUMN "callsSyncedAt" TIMESTAMP(3),
    ADD COLUMN "callsSyncError" TEXT,
    ADD COLUMN "callsSyncLeaseUntil" TIMESTAMP(3);

CREATE TABLE "voximplant_campaigns" (
    "tenantId" TEXT NOT NULL,
    "family" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "voximplant_campaigns_pkey" PRIMARY KEY ("tenantId", "family", "id"),
    CONSTRAINT "voximplant_campaigns_tenantId_fkey"
        FOREIGN KEY ("tenantId") REFERENCES "tenants" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "voximplant_calls" (
    "tenantId" TEXT NOT NULL,
    "voxCallId" BIGINT NOT NULL,
    "campaignFamily" TEXT,
    "campaignId" INTEGER,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "phone" TEXT,
    "attempt" INTEGER,
    "durationSeconds" INTEGER NOT NULL DEFAULT 0,
    "dialingSeconds" INTEGER,
    "completionCode" TEXT,
    "scenarioSuccess" BOOLEAN NOT NULL DEFAULT false,
    "hangupInitiator" TEXT,
    "costMicros" BIGINT,
    "processing" BOOLEAN NOT NULL DEFAULT false,
    "variables" JSONB,
    "syncedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "voximplant_calls_pkey" PRIMARY KEY ("tenantId", "voxCallId"),
    CONSTRAINT "voximplant_calls_tenantId_fkey"
        FOREIGN KEY ("tenantId") REFERENCES "tenants" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "voximplant_calls_tenantId_startedAt_idx" ON "voximplant_calls" ("tenantId", "startedAt");
CREATE INDEX "voximplant_calls_tenantId_campaignFamily_campaignId_startedAt_idx"
    ON "voximplant_calls" ("tenantId", "campaignFamily", "campaignId", "startedAt");

-- Messenger, Instagram Direct e Lead Ads (docs/meta-channels.md).
--
--   * meta_assets                Página do Facebook / conta do Instagram conectada a UM tenant (externalId único na
--                                plataforma: uma Página não atende duas contas). Token selado (secret-box).
--   * meta_authorizations        login na Meta aguardando a escolha das contas (30 min).
--   * meta_webhook_events        caixa de entrada durável do webhook (lease + retry, dedupe por eventKey).
--   * contact_social_identities  PSID/IGSID do contato por ativo + base da janela de 24h + origem de anúncio.
--   * meta_lead_forms            formulários de Lead Ads com mapeamento de campos e roteamento.
--   * meta_lead_intakes          cada lead recebido (leadgenId único = idempotência e Meta Lead ID).
--
-- Segurança em produção: só tabelas novas e vazias; as FKs para "tenants" e "contacts" pedem lock breve sem linhas
-- a validar. Nenhuma tabela existente é alterada.

BEGIN;

-- CreateEnum
CREATE TYPE "MetaAssetKind" AS ENUM ('FACEBOOK_PAGE', 'INSTAGRAM_ACCOUNT');

-- CreateEnum
CREATE TYPE "MetaConnectionStatus" AS ENUM ('ACTIVE', 'NEEDS_ATTENTION', 'DISCONNECTED');

-- CreateEnum
CREATE TYPE "MetaLeadIntakeStatus" AS ENUM ('PENDING', 'PROCESSED', 'FAILED');

-- CreateTable
CREATE TABLE "meta_assets" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" "MetaAssetKind" NOT NULL,
    "externalId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "username" TEXT,
    "pictureUrl" TEXT,
    "tokenCiphertext" TEXT NOT NULL,
    "leadsTokenCiphertext" TEXT,
    "metaUserId" TEXT,
    "grantedScopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "messagingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "leadsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "queueId" TEXT,
    "status" "MetaConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "statusCode" TEXT,
    "statusDetail" TEXT,
    "statusChangedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "lastEventAt" TIMESTAMP(3),
    "connectedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_authorizations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "tokenCiphertext" TEXT NOT NULL,
    "grantedScopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "clientBusinessId" TEXT,
    "metaUserId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meta_authorizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_webhook_events" (
    "id" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "object" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "tenantId" TEXT,
    "payload" JSONB,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meta_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contact_social_identities" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "channel" "ChannelType" NOT NULL,
    "assetExternalId" TEXT NOT NULL,
    "scopedId" TEXT NOT NULL,
    "username" TEXT,
    "displayName" TEXT,
    "profilePicUrl" TEXT,
    "lastInboundAt" TIMESTAMP(3),
    "referral" JSONB,
    "referralAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contact_social_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_lead_forms" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "locale" TEXT,
    "questions" JSONB NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "fieldMapping" JSONB NOT NULL DEFAULT '{}',
    "queueId" TEXT,
    "ownerStrategy" TEXT NOT NULL DEFAULT 'ROUND_ROBIN',
    "ownerId" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "recordConsent" BOOLEAN NOT NULL DEFAULT true,
    "leadsCount" INTEGER NOT NULL DEFAULT 0,
    "lastLeadAt" TIMESTAMP(3),
    "backfilledAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_lead_forms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_lead_intakes" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "leadgenId" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "adId" TEXT,
    "adName" TEXT,
    "adsetId" TEXT,
    "campaignId" TEXT,
    "campaignName" TEXT,
    "platform" TEXT,
    "isOrganic" BOOLEAN,
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "answers" JSONB,
    "status" "MetaLeadIntakeStatus" NOT NULL DEFAULT 'PENDING',
    "errorCode" TEXT,
    "errorDetail" TEXT,
    "contactId" TEXT,
    "leadId" TEXT,
    "matchedExisting" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_lead_intakes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "meta_assets_tenantId_kind_idx" ON "meta_assets"("tenantId", "kind");

-- CreateIndex
CREATE INDEX "meta_assets_metaUserId_idx" ON "meta_assets"("metaUserId");

-- CreateIndex
CREATE INDEX "meta_assets_pageId_idx" ON "meta_assets"("pageId");

-- CreateIndex
CREATE UNIQUE INDEX "meta_assets_kind_externalId_key" ON "meta_assets"("kind", "externalId");

-- CreateIndex
CREATE INDEX "meta_authorizations_tenantId_createdAt_idx" ON "meta_authorizations"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "meta_webhook_events_eventKey_key" ON "meta_webhook_events"("eventKey");

-- CreateIndex
CREATE INDEX "meta_webhook_events_nextAttemptAt_idx" ON "meta_webhook_events"("nextAttemptAt");

-- CreateIndex
CREATE INDEX "meta_webhook_events_assetId_occurredAt_idx" ON "meta_webhook_events"("assetId", "occurredAt");

-- CreateIndex
CREATE INDEX "contact_social_identities_tenantId_contactId_idx" ON "contact_social_identities"("tenantId", "contactId");

-- CreateIndex
CREATE UNIQUE INDEX "contact_social_identities_channel_assetExternalId_scopedId_key" ON "contact_social_identities"("channel", "assetExternalId", "scopedId");

-- CreateIndex
CREATE UNIQUE INDEX "meta_lead_forms_formId_key" ON "meta_lead_forms"("formId");

-- CreateIndex
CREATE INDEX "meta_lead_forms_tenantId_pageId_idx" ON "meta_lead_forms"("tenantId", "pageId");

-- CreateIndex
CREATE UNIQUE INDEX "meta_lead_intakes_leadgenId_key" ON "meta_lead_intakes"("leadgenId");

-- CreateIndex
CREATE INDEX "meta_lead_intakes_tenantId_formId_submittedAt_idx" ON "meta_lead_intakes"("tenantId", "formId", "submittedAt");

-- CreateIndex
CREATE INDEX "meta_lead_intakes_tenantId_status_createdAt_idx" ON "meta_lead_intakes"("tenantId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "meta_assets" ADD CONSTRAINT "meta_assets_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_social_identities" ADD CONSTRAINT "contact_social_identities_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meta_lead_forms" ADD CONSTRAINT "meta_lead_forms_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meta_lead_forms" ADD CONSTRAINT "meta_lead_forms_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "meta_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;

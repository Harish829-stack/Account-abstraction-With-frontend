-- Managed Alchemy webhooks: provider webhook registry, per-account subscriptions, management lock, heartbeat.
-- Written by hand (the Prisma schema engine is not available in the sandbox); compare with
-- `prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma` locally.

CREATE TABLE "ProviderWebhook" (
    "id" SERIAL NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'alchemy',
    "chainId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "shard" INTEGER NOT NULL DEFAULT 0,
    "name" TEXT NOT NULL,
    "providerWebhookId" TEXT,
    "url" TEXT NOT NULL,
    "variableName" TEXT,
    "encSigningKey" TEXT,
    "addressCount" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'creating',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderWebhook_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProviderWebhook_name_key" ON "ProviderWebhook"("name");
CREATE UNIQUE INDEX "ProviderWebhook_providerWebhookId_key" ON "ProviderWebhook"("providerWebhookId");
CREATE INDEX "ProviderWebhook_chainId_kind_status_idx" ON "ProviderWebhook"("chainId", "kind", "status");

CREATE TABLE "AccountWebhookSubscription" (
    "id" SERIAL NOT NULL,
    "smartAccountId" INTEGER NOT NULL,
    "chainId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "webhookRowId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountWebhookSubscription_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AccountWebhookSubscription_smartAccountId_kind_key" ON "AccountWebhookSubscription"("smartAccountId", "kind");
CREATE INDEX "AccountWebhookSubscription_webhookRowId_idx" ON "AccountWebhookSubscription"("webhookRowId");
CREATE INDEX "AccountWebhookSubscription_chainId_kind_idx" ON "AccountWebhookSubscription"("chainId", "kind");

ALTER TABLE "AccountWebhookSubscription" ADD CONSTRAINT "AccountWebhookSubscription_smartAccountId_fkey"
    FOREIGN KEY ("smartAccountId") REFERENCES "SmartAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AccountWebhookSubscription" ADD CONSTRAINT "AccountWebhookSubscription_webhookRowId_fkey"
    FOREIGN KEY ("webhookRowId") REFERENCES "ProviderWebhook"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "WebhookLock" (
    "key" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WebhookLock_pkey" PRIMARY KEY ("key")
);

CREATE TABLE "ServiceHeartbeat" (
    "name" TEXT NOT NULL,
    "beatAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceHeartbeat_pkey" PRIMARY KEY ("name")
);

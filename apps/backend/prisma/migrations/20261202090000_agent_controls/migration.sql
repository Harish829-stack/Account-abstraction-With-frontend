-- CreateTable
CREATE TABLE "AgentKillSwitch" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "source" TEXT NOT NULL,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentKillSwitch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentDecision" (
    "id" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "chainId" INTEGER NOT NULL,
    "smartAccount" TEXT NOT NULL,
    "agentAddress" TEXT,
    "actor" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "reason" TEXT,
    "userOpHash" TEXT,
    "callDataHash" TEXT,
    "model" TEXT,
    "promptHash" TEXT,
    "details" JSONB,

    CONSTRAINT "AgentDecision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentKillSwitch_key_key" ON "AgentKillSwitch"("key");

-- CreateIndex
CREATE INDEX "AgentDecision_chainId_smartAccount_createdAt_idx" ON "AgentDecision"("chainId", "smartAccount", "createdAt");

-- CreateIndex
CREATE INDEX "AgentDecision_chainId_smartAccount_event_createdAt_idx" ON "AgentDecision"("chainId", "smartAccount", "event", "createdAt");

-- CreateIndex
CREATE INDEX "AgentDecision_event_createdAt_idx" ON "AgentDecision"("event", "createdAt");

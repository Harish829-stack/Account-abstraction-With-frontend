-- Per-agent usage: cumulative amount used and operations used, settled from confirmed operations.
ALTER TABLE "SessionKey" ADD COLUMN "spentUnits" TEXT NOT NULL DEFAULT '0';
ALTER TABLE "SessionKey" ADD COLUMN "usesCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "AgentSpend" (
    "id" SERIAL NOT NULL,
    "userOpHash" TEXT NOT NULL,
    "sessionKeyId" INTEGER NOT NULL,
    "amount" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "AgentSpend_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentSpend_userOpHash_key" ON "AgentSpend"("userOpHash");

-- CreateIndex
CREATE INDEX "AgentSpend_sessionKeyId_status_idx" ON "AgentSpend"("sessionKeyId", "status");

-- AddForeignKey
ALTER TABLE "AgentSpend" ADD CONSTRAINT "AgentSpend_sessionKeyId_fkey" FOREIGN KEY ("sessionKeyId") REFERENCES "SessionKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;

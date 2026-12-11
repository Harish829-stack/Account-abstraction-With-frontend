-- AlterTable
ALTER TABLE "UserOperation" ADD COLUMN     "droppedReason" TEXT,
ADD COLUMN     "lastTrackError" TEXT,
ADD COLUMN     "nextCheckAt" TIMESTAMP(3),
ADD COLUMN     "submittedVia" TEXT,
ADD COLUMN     "trackAttempts" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PaymasterSponsorship" (
    "id" SERIAL NOT NULL,
    "chainId" INTEGER NOT NULL,
    "sender" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "userOpHash" TEXT,
    "mode" TEXT NOT NULL,
    "paymaster" TEXT NOT NULL,
    "maxCostWei" DECIMAL(78,0) NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymasterSponsorship_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserOperation_status_nextCheckAt_idx" ON "UserOperation"("status", "nextCheckAt");

-- CreateIndex
CREATE INDEX "PaymasterSponsorship_chainId_sender_createdAt_idx" ON "PaymasterSponsorship"("chainId", "sender", "createdAt");

-- CreateIndex
CREATE INDEX "PaymasterSponsorship_chainId_createdAt_idx" ON "PaymasterSponsorship"("chainId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PaymasterSponsorship_chainId_sender_nonce_key" ON "PaymasterSponsorship"("chainId", "sender", "nonce");

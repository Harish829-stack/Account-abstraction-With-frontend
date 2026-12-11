-- Agents created together share a groupId so they are presented as one assistant.
ALTER TABLE "SessionKey" ADD COLUMN     "groupId" TEXT;

-- CreateIndex
CREATE INDEX "SessionKey_smartAccountId_groupId_idx" ON "SessionKey"("smartAccountId", "groupId");

-- One profile per owner EOA; the username is display-only and unique case-insensitively (via usernameKey).
-- CreateTable
CREATE TABLE "UserProfile" (
    "ownerEoa" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "usernameKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserProfile_pkey" PRIMARY KEY ("ownerEoa")
);

-- CreateIndex
CREATE UNIQUE INDEX "UserProfile_usernameKey_key" ON "UserProfile"("usernameKey");

import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class AaProxyRepository {
  constructor(private readonly prisma: PrismaService) {}

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId }, include: { contracts: true } });
  }

  /**
   * Records an operation the proxy just handed to a bundler, so the receipt tracker follows it even if the app never
   * reports it. Ownership was verified on-chain before this point, so ownerEoa here is trustworthy. Never downgrades
   * an existing row (a fast receipt or the indexer may already have confirmed it).
   */
  async recordSubmitted(input: { chainId: number; sender: string; ownerEoa: string; userOpHash: string; callData: string }) {
    // Addresses are stored as the app sent them (checksummed or not); match case-insensitively to avoid duplicates.
    const account = await this.prisma.smartAccount.findFirst({
      where: { chainId: input.chainId, address: { equals: input.sender, mode: "insensitive" } },
      orderBy: { id: "asc" }
    }) ?? await this.prisma.smartAccount.upsert({
      where: { chainId_address: { chainId: input.chainId, address: input.sender } },
      update: {},
      create: { chainId: input.chainId, address: input.sender, ownerEoa: input.ownerEoa, salt: "0x" }
    });
    const existing = await this.prisma.userOperation.findUnique({ where: { hash: input.userOpHash }, select: { status: true } });
    if (existing && existing.status !== "dropped") return { account, created: false };
    await this.prisma.userOperation.upsert({
      where: { hash: input.userOpHash },
      // A dropped op being resubmitted with the same hash is live again: restart tracking.
      update: { status: "pending", droppedAt: null, droppedReason: null, trackAttempts: 0, nextCheckAt: null, lastTrackError: null, submittedVia: "proxy" },
      create: {
        hash: input.userOpHash,
        smartAccountId: account.id,
        chainId: input.chainId,
        status: "pending",
        label: "UserOperation",
        calldata: input.callData.length > 20_000 ? input.callData.slice(0, 20_000) : input.callData,
        submittedVia: "proxy"
      }
    });
    return { account, created: true };
  }
}

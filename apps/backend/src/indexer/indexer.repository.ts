import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class IndexerRepository {
  constructor(private readonly prisma: PrismaService) {}

  listIndexableChains() {
    return this.prisma.chain.findMany({
      where: {
        isActive: true,
        rpcUrl: { not: "" }
      },
      orderBy: [{ chainId: "asc" }]
    });
  }

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId } });
  }

  listSmartAccounts(chainId: number) {
    return this.prisma.smartAccount.findMany({
      where: { chainId },
      orderBy: [{ id: "asc" }]
    });
  }

  findSharedContract(key: string) {
    return this.prisma.sharedContract.findUnique({ where: { key } });
  }

  updateChainSync(chainId: number, input: { lastIndexedBlock?: number; lastSyncError?: string | null }) {
    return this.prisma.chain.update({
      where: { chainId },
      data: {
        lastIndexedBlock: input.lastIndexedBlock,
        lastSyncError: input.lastSyncError,
        lastSyncAt: new Date()
      }
    });
  }

  /**
   * Idempotent: re-scanning a block range (reorg overlap, webhook hint, manual poll) must not churn rows,
   * refresh `confirmedAt`, or replace a richer bundler receipt that the receipts service already stored.
   */
  async upsertIndexedUserOperation(input: {
    hash: string;
    smartAccountId: number;
    chainId: number;
    status: string;
    txHash: string;
    confirmedBlock: number;
    receipt: unknown;
  }) {
    const existing = await this.prisma.userOperation.findUnique({
      where: { hash: input.hash },
      select: { status: true, txHash: true, confirmedBlock: true, confirmedAt: true, receipt: true }
    });
    if (existing && existing.status === input.status && existing.txHash === input.txHash
      && existing.confirmedBlock === input.confirmedBlock && existing.confirmedAt) {
      return { changed: false as const };
    }

    await this.prisma.userOperation.upsert({
      where: { hash: input.hash },
      update: {
        status: input.status,
        txHash: input.txHash,
        confirmedBlock: input.confirmedBlock,
        // Seen on chain: whatever the tracker concluded before (e.g. dropped) no longer applies.
        droppedAt: null,
        droppedReason: null,
        nextCheckAt: null,
        // Keep the first confirmation time unless the transaction moved (reorg) or was never stamped.
        ...(existing?.confirmedAt && existing.txHash === input.txHash ? {} : { confirmedAt: new Date() }),
        // A bundler receipt stored earlier is richer than our log summary; only replace it if the transaction moved.
        ...(existing?.receipt && existing.txHash === input.txHash ? {} : { receipt: input.receipt as Prisma.InputJsonValue })
      },
      create: {
        hash: input.hash,
        smartAccountId: input.smartAccountId,
        chainId: input.chainId,
        status: input.status,
        label: "Indexed UserOperation",
        submittedVia: "indexer",
        txHash: input.txHash,
        confirmedBlock: input.confirmedBlock,
        confirmedAt: new Date(),
        calldata: "0x",
        receipt: input.receipt as Prisma.InputJsonValue
      }
    });
    return { changed: true as const, statusChanged: existing?.status !== input.status };
  }
}

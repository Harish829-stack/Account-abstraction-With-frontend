import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class ReceiptsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Pending operations whose next check is due (never-checked first, then oldest). */
  listDue(take: number, now = new Date()) {
    return this.prisma.userOperation.findMany({
      where: { status: "pending", OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      orderBy: [{ nextCheckAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
      take,
      include: { smartAccount: true, chain: true }
    });
  }

  /**
   * Leases one operation for checking by pushing its next check into the future under a guard, so two workers (or
   * two backend instances) never check the same operation at the same time. Returns false if someone else won.
   */
  async lease(hash: string, leaseMs: number, now = new Date()): Promise<boolean> {
    const result = await this.prisma.userOperation.updateMany({
      where: { hash, status: "pending", OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      data: { nextCheckAt: new Date(now.getTime() + leaseMs) }
    });
    return result.count === 1;
  }

  /**
   * Final outcome found on chain. Applies to pending or dropped rows only (an op we gave up on can still land), and
   * never overwrites a confirmation another writer (indexer, app) stored first. Returns whether this call changed it.
   */
  async settle(input: { hash: string; status: "confirmed" | "reverted"; txHash?: string; confirmedBlock?: number; receipt: unknown }): Promise<boolean> {
    const result = await this.prisma.userOperation.updateMany({
      where: { hash: input.hash, status: { in: ["pending", "dropped"] } },
      data: {
        status: input.status,
        txHash: input.txHash,
        confirmedBlock: input.confirmedBlock,
        confirmedAt: new Date(),
        droppedAt: null,
        droppedReason: null,
        nextCheckAt: null,
        lastTrackError: null,
        receipt: input.receipt as Prisma.InputJsonValue
      }
    });
    return result.count === 1;
  }

  /** Gives up on a still-pending operation. A later on-chain sighting (indexer or tracker) can still confirm it. */
  async drop(hash: string, reason: string): Promise<boolean> {
    const result = await this.prisma.userOperation.updateMany({
      where: { hash, status: "pending" },
      data: { status: "dropped", droppedAt: new Date(), droppedReason: reason.slice(0, 300), nextCheckAt: null }
    });
    return result.count === 1;
  }

  /** Still pending: record the attempt and when to look again. */
  reschedule(hash: string, nextCheckAt: Date, lastError: string | null) {
    return this.prisma.userOperation.updateMany({
      where: { hash, status: "pending" },
      data: { nextCheckAt, trackAttempts: { increment: 1 }, lastTrackError: lastError ? lastError.slice(0, 300) : null }
    });
  }

  findSharedContract(key: string) {
    return this.prisma.sharedContract.findUnique({ where: { key } });
  }

  trackerStats() {
    return this.prisma.userOperation.groupBy({ by: ["status"], _count: { _all: true } });
  }
}

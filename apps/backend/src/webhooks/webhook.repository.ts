import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

export interface NewWebhookEvent {
  provider: string;
  externalId: string;
  webhookId: string | null;
  chainId: number | null;
  hintFromBlock: number | null;
  hintToBlock: number | null;
  hintAddresses: string[];
  payload: unknown;
}

@Injectable()
export class WebhookRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns false when this event was already stored (provider retries, duplicate delivery). */
  async insertEvent(event: NewWebhookEvent): Promise<boolean> {
    const result = await this.prisma.webhookEvent.createMany({
      data: [{
        provider: event.provider,
        externalId: event.externalId,
        webhookId: event.webhookId,
        chainId: event.chainId,
        hintFromBlock: event.hintFromBlock,
        hintToBlock: event.hintToBlock,
        hintAddresses: event.hintAddresses as Prisma.InputJsonValue,
        payload: event.payload as Prisma.InputJsonValue
      }],
      skipDuplicates: true
    });
    return result.count === 1;
  }

  /**
   * Leases due events. An event is claimed by flipping it to `processing` under a guard, so two workers (or two
   * backend instances) can never run the same event; a crashed worker's lease simply expires.
   */
  async claimDue(limit: number, leaseMs: number, now = new Date()) {
    const due = {
      OR: [
        { status: "pending", nextAttemptAt: { lte: now } },
        { status: "processing", lockedUntil: { lt: now } }
      ]
    };
    const candidates = await this.prisma.webhookEvent.findMany({ where: due, orderBy: { id: "asc" }, take: limit });
    const claimed: typeof candidates = [];
    for (const event of candidates) {
      const result = await this.prisma.webhookEvent.updateMany({
        where: { id: event.id, ...due },
        data: { status: "processing", lockedUntil: new Date(now.getTime() + leaseMs), attempts: { increment: 1 } }
      });
      if (result.count === 1) claimed.push({ ...event, attempts: event.attempts + 1 });
    }
    return claimed;
  }

  markDone(id: number, note?: string) {
    return this.prisma.webhookEvent.update({
      where: { id },
      data: { status: "done", processedAt: new Date(), lockedUntil: null, lastError: note ?? null }
    });
  }

  markFailed(id: number, error: string) {
    return this.prisma.webhookEvent.update({
      where: { id },
      data: { status: "failed", processedAt: new Date(), lockedUntil: null, lastError: error.slice(0, 512) }
    });
  }

  reschedule(id: number, nextAttemptAt: Date, error: string) {
    return this.prisma.webhookEvent.update({
      where: { id },
      data: { status: "pending", lockedUntil: null, nextAttemptAt, lastError: error.slice(0, 512) }
    });
  }

  purgeBefore(before: Date) {
    return this.prisma.webhookEvent.deleteMany({
      where: { status: { in: ["done", "failed"] }, receivedAt: { lt: before } }
    });
  }

  async stats() {
    const [groups, oldestPending, latest, unsynced] = await Promise.all([
      this.prisma.webhookEvent.groupBy({ by: ["status"], _count: { _all: true } }),
      this.prisma.webhookEvent.findFirst({ where: { status: { in: ["pending", "processing"] } }, orderBy: { receivedAt: "asc" }, select: { receivedAt: true } }),
      this.prisma.webhookEvent.findFirst({ orderBy: { receivedAt: "desc" }, select: { receivedAt: true } }),
      this.prisma.smartAccount.count({ where: { webhookSyncedAt: null } })
    ]);
    return {
      counts: Object.fromEntries(groups.map((group) => [group.status, group._count._all])),
      oldestPendingAt: oldestPending?.receivedAt ?? null,
      lastReceivedAt: latest?.receivedAt ?? null,
      unsyncedAccounts: unsynced
    };
  }

  chainExists(chainId: number) {
    return this.prisma.chain.findFirst({ where: { chainId, isActive: true }, select: { chainId: true } }).then(Boolean);
  }

  listUnsyncedAccounts(chainId: number, limit: number) {
    return this.prisma.smartAccount.findMany({
      where: { chainId, webhookSyncedAt: null },
      orderBy: { id: "asc" },
      take: limit,
      select: { id: true, address: true }
    });
  }

  markAccountsSynced(ids: number[]) {
    return this.prisma.smartAccount.updateMany({ where: { id: { in: ids } }, data: { webhookSyncedAt: new Date() } });
  }

  /** Forget what we told the provider, so the next reconcile registers every address again. */
  clearAccountSync(chainId?: number) {
    return this.prisma.smartAccount.updateMany({
      where: chainId === undefined ? {} : { chainId },
      data: { webhookSyncedAt: null }
    });
  }
}

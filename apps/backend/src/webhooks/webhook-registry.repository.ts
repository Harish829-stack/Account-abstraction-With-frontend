import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import type { WebhookKind } from "./webhook-kinds";

export interface ProviderWebhookRow {
  id: number;
  chainId: number;
  kind: string;
  shard: number;
  name: string;
  providerWebhookId: string | null;
  url: string;
  variableName: string | null;
  encSigningKey: string | null;
  addressCount: number;
  status: string;
}

export interface PendingAccount {
  id: number;
  address: string;
}

/** Database side of webhook management: the provider webhook registry, per-account subscriptions, the lock and the heartbeat. */
@Injectable()
export class WebhookRegistryRepository {
  constructor(private readonly prisma: PrismaService) {}

  async listActiveChainIds(): Promise<number[]> {
    const chains = await this.prisma.chain.findMany({ where: { isActive: true }, select: { chainId: true }, orderBy: { chainId: "asc" } });
    return chains.map((chain) => chain.chainId);
  }

  listRows(filter: { chainId?: number; kind?: WebhookKind; status?: string } = {}): Promise<ProviderWebhookRow[]> {
    return this.prisma.providerWebhook.findMany({ where: filter, orderBy: [{ chainId: "asc" }, { kind: "asc" }, { shard: "asc" }, { id: "asc" }] });
  }

  /** Reserves the row (and so the name) before anything is created at the provider. */
  async reserveRow(input: { chainId: number; kind: WebhookKind; shard: number; url: string; nameFor: (rowId: number) => string }): Promise<ProviderWebhookRow> {
    const created = await this.prisma.providerWebhook.create({
      data: { chainId: input.chainId, kind: input.kind, shard: input.shard, url: input.url, name: `pending-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }
    });
    return this.prisma.providerWebhook.update({ where: { id: created.id }, data: { name: input.nameFor(created.id) } });
  }

  completeRow(id: number, data: { providerWebhookId: string; encSigningKey: string; variableName: string | null }) {
    return this.prisma.providerWebhook.update({ where: { id }, data: { ...data, status: "active" } });
  }

  setUrl(id: number, url: string) {
    return this.prisma.providerWebhook.update({ where: { id }, data: { url } });
  }

  /** Deleting a row also deletes its subscriptions (cascade), which makes those accounts pending again. */
  deleteRow(id: number) {
    return this.prisma.providerWebhook.deleteMany({ where: { id } });
  }

  async nextShard(chainId: number, kind: WebhookKind): Promise<number> {
    const last = await this.prisma.providerWebhook.findFirst({ where: { chainId, kind }, orderBy: { shard: "desc" }, select: { shard: true } });
    return last ? last.shard + 1 : 0;
  }

  /** Accounts that no webhook of this kind delivers yet. */
  listPendingAccounts(chainId: number, kind: WebhookKind, limit: number): Promise<PendingAccount[]> {
    return this.prisma.smartAccount.findMany({
      where: { chainId, webhookSubscriptions: { none: { kind } } },
      orderBy: { id: "asc" },
      take: limit,
      select: { id: true, address: true }
    });
  }

  /** Records subscriptions after the provider accepted the addresses, and keeps the row's count exact. */
  async addSubscriptions(row: { id: number; chainId: number; kind: WebhookKind }, accountIds: number[]): Promise<void> {
    if (accountIds.length > 0) {
      await this.prisma.accountWebhookSubscription.createMany({
        data: accountIds.map((smartAccountId) => ({ smartAccountId, chainId: row.chainId, kind: row.kind, webhookRowId: row.id })),
        skipDuplicates: true
      });
    }
    const count = await this.prisma.accountWebhookSubscription.count({ where: { webhookRowId: row.id } });
    await this.prisma.providerWebhook.update({ where: { id: row.id }, data: { addressCount: count } });
  }

  /** Forget what we told the provider so the next pass registers every account again (adds are idempotent). */
  clearSubscriptions(chainId?: number) {
    return this.prisma.accountWebhookSubscription.deleteMany({ where: chainId === undefined ? {} : { chainId } });
  }

  async pendingCounts(chainIds: number[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const chainId of chainIds) {
      for (const kind of ["ADDRESS_ACTIVITY", "ENTRYPOINT_LOGS", "ACCOUNT_LOGS"] as const) {
        out[`${chainId}:${kind}`] = await this.prisma.smartAccount.count({ where: { chainId, webhookSubscriptions: { none: { kind } } } });
      }
    }
    return out;
  }

  listAccountsByAddresses(chainId: number, addresses: string[]): Promise<{ id: number; address: string }[]> {
    if (addresses.length === 0) return Promise.resolve([]);
    return this.prisma.smartAccount.findMany({
      where: { chainId, address: { in: addresses.map((address) => address.toLowerCase()), mode: "insensitive" } },
      select: { id: true, address: true }
    });
  }

  listAccountsAfter(afterId: number, limit: number): Promise<{ id: number; address: string; chainId: number }[]> {
    return this.prisma.smartAccount.findMany({ where: { id: { gt: afterId } }, orderBy: { id: "asc" }, take: limit, select: { id: true, address: true, chainId: true } });
  }

  // ── cross-instance lock ────────────────────────────────────────────────────────────────────────────────────────

  async tryAcquireLock(key: string, holder: string, ttlMs: number, now = new Date()): Promise<boolean> {
    const expiresAt = new Date(now.getTime() + ttlMs);
    try {
      await this.prisma.webhookLock.create({ data: { key, holder, expiresAt } });
      return true;
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
    }
    const taken = await this.prisma.webhookLock.updateMany({
      where: { key, OR: [{ expiresAt: { lt: now } }, { holder }] },
      data: { holder, expiresAt }
    });
    return taken.count === 1;
  }

  async renewLock(key: string, holder: string, ttlMs: number, now = new Date()): Promise<boolean> {
    const renewed = await this.prisma.webhookLock.updateMany({ where: { key, holder }, data: { expiresAt: new Date(now.getTime() + ttlMs) } });
    return renewed.count === 1;
  }

  releaseLock(key: string, holder: string) {
    return this.prisma.webhookLock.deleteMany({ where: { key, holder } });
  }

  // ── heartbeat ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** Records a beat and returns the previous one (null the very first time). */
  async beat(name: string, now = new Date()): Promise<Date | null> {
    const previous = await this.prisma.serviceHeartbeat.findUnique({ where: { name } });
    await this.prisma.serviceHeartbeat.upsert({ where: { name }, create: { name, beatAt: now }, update: { beatAt: now } });
    return previous?.beatAt ?? null;
  }

  async lastBeat(name: string): Promise<Date | null> {
    return (await this.prisma.serviceHeartbeat.findUnique({ where: { name } }))?.beatAt ?? null;
  }
}

import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { Gauge, type Registry } from "@prometheus-io/client";
import { PrismaService } from "../prisma/prisma.service";
import { registry as defaultRegistry } from "./metrics";

/** Statuses a WebhookEvent row can be in (see prisma/schema.prisma). Anything else is reported as "other". */
const WEBHOOK_STATUSES = ["pending", "processing", "done", "failed"] as const;

export interface DomainSnapshot {
  webhookByStatus: Record<string, number>;
  oldestPendingWebhookAgeSeconds: number;
  pendingUserOps: number;
  oldestPendingUserOpAgeSeconds: number;
  chains: Array<{ chainId: number; lastIndexedBlock: number | null; lastSyncAgeSeconds: number | null; hasSyncError: boolean }>;
  heartbeats: Array<{ name: string; ageSeconds: number }>;
}

/**
 * Business-health gauges read from our own database at scrape time. Deliberately NO chain RPC: the project's RPC budget
 * is the scarcest resource, and DB-derived lag (sync age, queue age, heartbeats) already shows when RPC or the workers
 * are unhealthy. Results are cached for `ttlMs` so frequent scrapes (or several Prometheus replicas) cost one query set.
 * Labels are bounded: status names, numeric chain ids and the fixed heartbeat names, never addresses or hashes.
 */
@Injectable()
export class DomainMetricsService implements OnModuleInit {
  private readonly logger = new Logger(DomainMetricsService.name);
  private cache: { at: number; value: DomainSnapshot } | undefined;
  private inflight: Promise<DomainSnapshot | undefined> | undefined;

  constructor(private readonly prisma: PrismaService, private readonly ttlMs = 15_000, private readonly reg: Registry = defaultRegistry) {}

  onModuleInit(): void {
    this.register(this.reg);
  }

  /** Exposed for tests; registers the gauges on `reg`. */
  register(reg: Registry): void {
    const snapshot = () => this.snapshot();
    const gauge = (name: string, help: string, labelNames: string[], fill: (g: Gauge<string>, s: DomainSnapshot) => void) =>
      new Gauge({
        name, help, labelNames, registers: [reg],
        async collect() {
          const snap = await snapshot();
          if (snap) fill(this as Gauge<string>, snap);
        }
      });

    // Always present, so an alert can tell "queue is empty" (0 pending) from "database unreadable" (this gauge is 0).
    new Gauge({
      name: "domain_metrics_up",
      help: "1 when the database-derived gauges below are current, 0 when the database could not be read and they are stale or absent",
      registers: [reg],
      async collect() {
        this.set((await snapshot()) ? 1 : 0);
      }
    });
    gauge("webhook_events", "Webhook events in the processing queue by status", ["status"], (g, s) => {
      for (const status of [...WEBHOOK_STATUSES, "other"]) g.set({ status }, s.webhookByStatus[status] ?? 0);
    });
    gauge("webhook_oldest_pending_age_seconds", "Age of the oldest webhook event still waiting to be processed (0 when none)", [], (g, s) =>
      g.set(s.oldestPendingWebhookAgeSeconds));
    gauge("userops_pending", "User operations submitted but not yet confirmed, reverted or dropped", [], (g, s) => g.set(s.pendingUserOps));
    gauge("userops_oldest_pending_age_seconds", "Age of the oldest pending user operation (0 when none)", [], (g, s) =>
      g.set(s.oldestPendingUserOpAgeSeconds));
    gauge("chain_last_indexed_block", "Last block the indexer finished scanning per chain", ["chain_id"], (g, s) => {
      for (const c of s.chains) if (c.lastIndexedBlock !== null) g.set({ chain_id: String(c.chainId) }, c.lastIndexedBlock);
    });
    gauge("chain_last_sync_age_seconds", "Seconds since the indexer last synced the chain", ["chain_id"], (g, s) => {
      for (const c of s.chains) if (c.lastSyncAgeSeconds !== null) g.set({ chain_id: String(c.chainId) }, c.lastSyncAgeSeconds);
    });
    gauge("chain_sync_error", "1 when the chain's last sync recorded an error", ["chain_id"], (g, s) => {
      for (const c of s.chains) g.set({ chain_id: String(c.chainId) }, c.hasSyncError ? 1 : 0);
    });
    gauge("service_heartbeat_age_seconds", "Seconds since a background service last wrote its heartbeat", ["name"], (g, s) => {
      for (const h of s.heartbeats) g.set({ name: h.name }, h.ageSeconds);
    });
  }

  /** Cached, single-flight snapshot; undefined when the database cannot be read (the gauges then keep no value). */
  async snapshot(now = Date.now()): Promise<DomainSnapshot | undefined> {
    if (this.cache && now - this.cache.at < this.ttlMs) return this.cache.value;
    this.inflight ??= this.load(now).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private async load(now: number): Promise<DomainSnapshot | undefined> {
    try {
      const [byStatus, oldestWebhook, pendingOps, oldestOp, chains, beats] = await Promise.all([
        this.prisma.webhookEvent.groupBy({ by: ["status"], _count: { _all: true } }),
        this.prisma.webhookEvent.findFirst({ where: { status: "pending" }, orderBy: { receivedAt: "asc" }, select: { receivedAt: true } }),
        this.prisma.userOperation.count({ where: { status: "pending" } }),
        this.prisma.userOperation.findFirst({ where: { status: "pending" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
        this.prisma.chain.findMany({
          where: { isActive: true },
          select: { chainId: true, lastIndexedBlock: true, lastSyncAt: true, lastSyncError: true },
          orderBy: { chainId: "asc" }
        }),
        this.prisma.serviceHeartbeat.findMany({ select: { name: true, beatAt: true } })
      ]);
      const age = (d: Date | null | undefined) => (d ? Math.max(0, (now - d.getTime()) / 1000) : 0);
      const webhookByStatus: Record<string, number> = {};
      for (const row of byStatus) {
        const key = (WEBHOOK_STATUSES as readonly string[]).includes(row.status) ? row.status : "other";
        webhookByStatus[key] = (webhookByStatus[key] ?? 0) + row._count._all;
      }
      const value: DomainSnapshot = {
        webhookByStatus,
        oldestPendingWebhookAgeSeconds: age(oldestWebhook?.receivedAt),
        pendingUserOps: pendingOps,
        oldestPendingUserOpAgeSeconds: age(oldestOp?.createdAt),
        chains: chains.map((c) => ({
          chainId: c.chainId,
          lastIndexedBlock: c.lastIndexedBlock,
          lastSyncAgeSeconds: c.lastSyncAt ? age(c.lastSyncAt) : null,
          hasSyncError: Boolean(c.lastSyncError)
        })),
        heartbeats: beats.map((b) => ({ name: b.name, ageSeconds: age(b.beatAt) }))
      };
      this.cache = { at: now, value };
      return value;
    } catch (error) {
      this.logger.warn(`domain metrics unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return this.cache?.value; // serve the last good snapshot rather than dropping the series on a DB blip
    }
  }
}

import { Registry } from "@prometheus-io/client";
import { DomainMetricsService } from "../src/metrics/domain-metrics.service";

const NOW = Date.parse("2026-12-10T10:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000);

function fakePrisma(over: Record<string, unknown> = {}) {
  return {
    webhookEvent: {
      groupBy: jest.fn().mockResolvedValue([
        { status: "pending", _count: { _all: 3 } }, { status: "done", _count: { _all: 40 } },
        { status: "failed", _count: { _all: 1 } }, { status: "weird", _count: { _all: 2 } }
      ]),
      findFirst: jest.fn().mockResolvedValue({ receivedAt: ago(90) })
    },
    userOperation: { count: jest.fn().mockResolvedValue(2), findFirst: jest.fn().mockResolvedValue({ createdAt: ago(30) }) },
    chain: {
      findMany: jest.fn().mockResolvedValue([
        { chainId: 84532, lastIndexedBlock: 1234, lastSyncAt: ago(12), lastSyncError: null },
        { chainId: 11155111, lastIndexedBlock: null, lastSyncAt: null, lastSyncError: "rpc down" }
      ])
    },
    serviceHeartbeat: { findMany: jest.fn().mockResolvedValue([{ name: "webhook-manager", beatAt: ago(45) }]) },
    ...over
  } as never;
}

async function scrape(reg: Registry): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const line of (await reg.metrics()).split("\n")) {
    const m = /^([a-z_]+(?:\{[^}]*\})?) (\S+)$/.exec(line);
    if (m && !line.startsWith("#")) out[m[1]] = Number(m[2]);
  }
  return out;
}

describe("DomainMetricsService", () => {
  it("exposes queue, pending-op, sync and heartbeat gauges from the database", async () => {
    const reg = new Registry();
    const svc = new DomainMetricsService(fakePrisma(), 15_000, reg);
    svc.register(reg);
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const m = await scrape(reg);
    expect(m['webhook_events{status="pending"}']).toBe(3);
    expect(m['webhook_events{status="done"}']).toBe(40);
    expect(m['webhook_events{status="processing"}']).toBe(0);
    expect(m['webhook_events{status="other"}']).toBe(2); // unknown statuses cannot create new label values
    expect(m.webhook_oldest_pending_age_seconds).toBe(90);
    expect(m.userops_pending).toBe(2);
    expect(m.userops_oldest_pending_age_seconds).toBe(30);
    expect(m['chain_last_indexed_block{chain_id="84532"}']).toBe(1234);
    expect(m['chain_last_sync_age_seconds{chain_id="84532"}']).toBe(12);
    expect(m['chain_sync_error{chain_id="11155111"}']).toBe(1);
    expect(m['chain_sync_error{chain_id="84532"}']).toBe(0);
    expect(m['chain_last_sync_age_seconds{chain_id="11155111"}']).toBeUndefined(); // never synced: no fake zero
    expect(m['service_heartbeat_age_seconds{name="webhook-manager"}']).toBe(45);
    jest.restoreAllMocks();
  });

  it("reports zero ages when nothing is pending", async () => {
    const reg = new Registry();
    const prisma = fakePrisma();
    (prisma as any).webhookEvent.findFirst.mockResolvedValue(null);
    (prisma as any).userOperation.findFirst.mockResolvedValue(null);
    new DomainMetricsService(prisma, 0, reg).register(reg);
    const m = await scrape(reg);
    expect(m.webhook_oldest_pending_age_seconds).toBe(0);
    expect(m.userops_oldest_pending_age_seconds).toBe(0);
  });

  it("caches for the ttl and runs one query set for concurrent scrapes", async () => {
    const prisma = fakePrisma();
    const svc = new DomainMetricsService(prisma, 15_000, new Registry());
    await Promise.all([svc.snapshot(NOW), svc.snapshot(NOW), svc.snapshot(NOW)]);
    await svc.snapshot(NOW + 14_000);
    expect((prisma as any).chain.findMany).toHaveBeenCalledTimes(1);
    await svc.snapshot(NOW + 16_000);
    expect((prisma as any).chain.findMany).toHaveBeenCalledTimes(2);
  });

  it("serves the last good snapshot when the database fails, and never throws into /metrics", async () => {
    const prisma = fakePrisma();
    const svc = new DomainMetricsService(prisma, 1_000, new Registry());
    const good = await svc.snapshot(NOW);
    expect(good?.pendingUserOps).toBe(2);
    (prisma as any).chain.findMany.mockRejectedValue(new Error("db down"));
    await expect(svc.snapshot(NOW + 5_000)).resolves.toEqual(good);

    const cold = new DomainMetricsService(fakePrisma({ chain: { findMany: jest.fn().mockRejectedValue(new Error("db down")) } }), 1_000, new Registry());
    await expect(cold.snapshot(NOW)).resolves.toBeUndefined();
  });

  it("a failing database still lets the registry render; domain_metrics_up tells the two cases apart", async () => {
    const reg = new Registry();
    new DomainMetricsService(fakePrisma({ chain: { findMany: jest.fn().mockRejectedValue(new Error("db down")) } }), 0, reg).register(reg);
    const m = await scrape(reg);
    expect(m.domain_metrics_up).toBe(0);
    expect(m['chain_sync_error{chain_id="84532"}']).toBeUndefined();
    const healthy = new Registry();
    new DomainMetricsService(fakePrisma(), 0, healthy).register(healthy);
    expect((await scrape(healthy)).domain_metrics_up).toBe(1);
  });
});

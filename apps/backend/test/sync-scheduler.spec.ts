import { activeIntervalMs, isOverdue, loadSchedulerConfig, SyncSchedulerService, type Candidate } from "../src/sync/sync-scheduler.service";
import { webhookPath } from "../src/common/webhook-path";
import { DependencyGate, setDependencyGateForTests } from "../src/common/dependency-gate";

const config = loadSchedulerConfig({});
const MIN = 60_000;
const cand = (ageMin: number | null, subs: number, now: number): Candidate => ({
  address: "0xabc", chainId: 1, ledgerUpdatedAt: ageMin === null ? null : new Date(now - ageMin * MIN), _count: { webhookSubscriptions: subs }
});

describe("scheduler policy (Harbour intervals)", () => {
  const now = 1_000_000_000_000;
  it("uses 3 min without webhook cover, 30 min with it, and 3 min again when the webhook path is down", () => {
    expect(config.gapMs).toBe(3 * MIN);
    expect(config.safetyMs).toBe(30 * MIN);
    expect(config.fullMs).toBe(24 * 60 * MIN);
    expect(activeIntervalMs(cand(10, 0, now), config, true)).toBe(config.gapMs);
    expect(activeIntervalMs(cand(10, 1, now), config, true)).toBe(config.safetyMs);
    expect(activeIntervalMs(cand(10, 1, now), config, false)).toBe(config.gapMs);
  });
  it("is overdue only past its interval; never-synced rows are always overdue", () => {
    expect(isOverdue(cand(10, 1, now), config.safetyMs, now)).toBe(false);
    expect(isOverdue(cand(31, 1, now), config.safetyMs, now)).toBe(true);
    expect(isOverdue(cand(null, 1, now), config.safetyMs, now)).toBe(true);
  });
});

describe("SyncSchedulerService.tick", () => {
  const now = Date.now();
  const build = (active: Candidate[], dormant: Candidate[], opts: { lease?: string; syncFail?: boolean } = {}) => {
    const repo = { listSyncCandidates: jest.fn(async ({ tier }: { tier: string }) => (tier === "active" ? active : dormant)) };
    const sync = { syncAccount: jest.fn(async () => { if (opts.syncFail) throw new Error("rpc down"); }) };
    const redis = { tryLease: jest.fn(async () => opts.lease ?? "acquired"), releaseLease: jest.fn(async () => undefined) };
    process.env.SYNC_SPACING_MS = "1";
    const service = new SyncSchedulerService(repo as never, sync as never, redis as never);
    return { service, repo, sync, redis };
  };
  beforeEach(() => { setDependencyGateForTests(new DependencyGate()); webhookPath.reachable = true; });

  it("syncs overdue active rows by tier interval and dormant rows from the full pass", async () => {
    const { service, sync } = build([cand(40, 1, now), cand(10, 1, now), cand(5, 0, now)], [cand(25 * 60, 0, now)]);
    const out = await service.tick(now);
    expect(out).toEqual({ active: 2, inactive: 1, failed: 0 });
    expect(sync.syncAccount).toHaveBeenCalledTimes(3);
    expect(sync.syncAccount).toHaveBeenCalledWith("0xabc", 1, "FULL_SYNC");
  });
  it("does nothing when another instance holds the lease", async () => {
    const { service, repo, sync } = build([cand(99, 0, now)], [], { lease: "held" });
    await service.tick(now);
    expect(repo.listSyncCandidates).not.toHaveBeenCalled();
    expect(sync.syncAccount).not.toHaveBeenCalled();
  });
  it("backs a failing account off instead of retrying every tick", async () => {
    const { service, sync } = build([cand(99, 0, now)], [], { syncFail: true });
    await service.tick(now);
    await service.tick(now + 10_000);
    expect(sync.syncAccount).toHaveBeenCalledTimes(1);
  });
  it("skips the whole tick while the database gate is closed", async () => {
    const gate = new DependencyGate({ threshold: 1 });
    gate.failure("db", new Error("x"));
    setDependencyGateForTests(gate);
    const { service, repo } = build([cand(99, 0, now)], []);
    await service.tick(now);
    expect(repo.listSyncCandidates).not.toHaveBeenCalled();
  });
});

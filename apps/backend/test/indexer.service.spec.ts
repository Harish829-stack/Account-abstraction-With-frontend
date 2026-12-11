import { IndexerService } from "../src/indexer/indexer.service";
import { IndexerRepository } from "../src/indexer/indexer.repository";
import { RpcGateway, loadRpcGatewayConfig, setRpcGatewayForTests, type FetchLike } from "../src/common/rpc";
import { LeaseLock } from "../src/common/lease-lock";
import { EventBus, InMemoryEventBus, type AaEvent } from "../src/events/event-bus";
import { RedisService } from "../src/redis/redis.service";

const RPC = "https://rpc.indexer-test.example/v2/abc123abc123abc123abc123abc123";
const FALLBACK = "https://fallback.indexer-test.example";
const TOPIC = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";

const hexn = (n: number) => `0x${n.toString(16)}`;
const addr = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
const pad = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
const hash = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;

function makeLog(account: string, block: number, n: number, success = true) {
  return {
    address: "0x0000000071727de22e5e9d8baf0edac6f37da032",
    blockNumber: hexn(block),
    blockHash: hash(9000 + block),
    transactionHash: hash(5000 + n),
    logIndex: hexn(n),
    data: `0x${"0".repeat(64)}${(success ? 1 : 0).toString(16).padStart(64, "0")}${"0".repeat(128)}`,
    topics: [TOPIC, hash(n), pad(account), pad(addr(0xbb))]
  };
}

interface Harness {
  service: IndexerService;
  repo: jest.Mocked<Pick<IndexerRepository, "listIndexableChains" | "listSmartAccounts" | "updateChainSync" | "upsertIndexedUserOperation" | "findChain">>;
  rpcCalls: Array<{ url: string; method: string; params: any[] }>;
  setHead: (n: number) => void;
}

function build(opts: {
  accounts: number;
  lastIndexedBlock: number | null;
  head?: number;
  logs?: (from: number, to: number, accounts: string[]) => unknown[];
  failFirstOn429?: boolean;
  env?: Record<string, string>;
  lease?: LeaseLock;
  events?: EventBus;
}): Harness {
  Object.assign(process.env, {
    USEROP_INDEXER_CONFIRMATIONS: "2",
    USEROP_INDEXER_BLOCK_RANGE: "500",
    USEROP_INDEXER_ACCOUNTS_PER_QUERY: "50",
    USEROP_INDEXER_REORG_OVERLAP_BLOCKS: "6",
    USEROP_INDEXER_MAX_BLOCKS_PER_POLL: "5000",
    ...opts.env
  });
  let head = opts.head ?? 10_000;
  const rpcCalls: Harness["rpcCalls"] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body);
    rpcCalls.push({ url, method: body.method, params: body.params });
    const respond = (status: number, payload: unknown) => ({
      ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(payload)
    });
    if (url.includes("dead.indexer-test")) return respond(500, { error: { message: `upstream failed at ${url}` } });
    if (opts.failFirstOn429 && url === RPC) return respond(429, { error: { message: "Too Many Requests" } });
    if (body.method === "eth_chainId") return respond(200, { result: hexn(11155111) });
    if (body.method === "eth_blockNumber") return respond(200, { result: hexn(head) });
    if (body.method === "eth_getLogs") {
      const f = body.params[0];
      const accounts = (f.topics[2] as string[]).map((t) => `0x${t.slice(26)}`);
      return respond(200, { result: opts.logs ? opts.logs(Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock)), accounts) : [] });
    }
    return respond(200, { result: null });
  };
  const gateway = new RpcGateway(loadRpcGatewayConfig({ RPC_PROVIDER_RPS: "custom=1000" }), {
    fetch: fetchImpl, now: () => Date.now(), sleep: async () => undefined, random: () => 0.5
  });
  gateway.registerPool(RPC, opts.failFirstOn429 ? [FALLBACK] : [], "11155111");
  setRpcGatewayForTests(gateway);

  const chain = { id: 1, chainId: 11155111, name: "Sepolia", rpcUrl: RPC, isActive: true, lastIndexedBlock: opts.lastIndexedBlock };
  const accounts = Array.from({ length: opts.accounts }, (_, i) => ({ id: i + 1, address: addr(i + 1), chainId: 11155111 }));
  const repo = {
    listIndexableChains: jest.fn().mockImplementation(async () => [{ ...chain }]),
    listSmartAccounts: jest.fn().mockResolvedValue(accounts),
    findChain: jest.fn().mockImplementation(async () => ({ ...chain })),
    updateChainSync: jest.fn().mockImplementation(async (_id: number, input: { lastIndexedBlock?: number }) => {
      if (input.lastIndexedBlock !== undefined) chain.lastIndexedBlock = input.lastIndexedBlock;
    }),
    upsertIndexedUserOperation: jest.fn().mockResolvedValue({ changed: true })
  };
  return { service: new IndexerService(repo as unknown as IndexerRepository, opts.lease, opts.events), repo, rpcCalls, setHead: (n) => { head = n; } };
}

afterEach(() => setRpcGatewayForTests(undefined));

describe("IndexerService batching", () => {
  it("asks for all accounts in a few OR-ed queries instead of one query per account", async () => {
    const h = build({ accounts: 120, lastIndexedBlock: 9_900 });
    const summary = await h.service.pollOnce();
    const getLogs = h.rpcCalls.filter((c) => c.method === "eth_getLogs");
    // 120 accounts at 50 per query = 3 requests for the window, not 120.
    expect(getLogs).toHaveLength(3);
    const sent = getLogs.flatMap((c) => c.params[0].topics[2] as string[]);
    expect(new Set(sent).size).toBe(120);
    expect(summary.errors).toBe(0);
  });

  it("maps each log back to the right account and stores it once", async () => {
    const h = build({
      accounts: 3,
      lastIndexedBlock: 9_900,
      logs: (from, _to, accounts) => (accounts.includes(addr(2)) && from <= 9_950 ? [makeLog(addr(2), 9_950, 7)] : [])
    });
    const summary = await h.service.pollOnce();
    expect(h.repo.upsertIndexedUserOperation).toHaveBeenCalledTimes(1);
    expect(h.repo.upsertIndexedUserOperation).toHaveBeenCalledWith(expect.objectContaining({
      smartAccountId: 2, chainId: 11155111, status: "confirmed", hash: hash(7), confirmedBlock: 9_950
    }));
    expect(summary.indexedOps).toBe(1);
  });

  it("records reverted operations", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, logs: () => [makeLog(addr(1), 9_950, 1, false)] });
    await h.service.pollOnce();
    expect(h.repo.upsertIndexedUserOperation).toHaveBeenCalledWith(expect.objectContaining({ status: "reverted" }));
  });

  it("does not count unchanged rows as newly indexed", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, logs: () => [makeLog(addr(1), 9_950, 1)] });
    h.repo.upsertIndexedUserOperation.mockResolvedValue({ changed: false });
    const summary = await h.service.pollOnce();
    expect(summary.indexedOps).toBe(0);
    expect(summary.scannedLogs).toBeGreaterThan(0);
  });
});

describe("IndexerService reliability", () => {
  it("re-reads a few blocks behind the checkpoint to survive shallow reorgs", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900 });
    await h.service.pollOnce();
    const first = h.rpcCalls.find((c) => c.method === "eth_getLogs");
    expect(Number(BigInt(first!.params[0].fromBlock))).toBe(9_900 + 1 - 6);
  });

  it("never moves the checkpoint backwards because of the overlap", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_998, head: 10_000 });
    await h.service.pollOnce();
    const moves = h.repo.updateChainSync.mock.calls.map((c) => c[1].lastIndexedBlock).filter((v) => v !== undefined);
    expect(moves.every((v) => (v as number) >= 9_998)).toBe(true);
  });

  it("limits catch-up per poll and resumes from the saved checkpoint next time", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 100, head: 50_000, env: { USEROP_INDEXER_MAX_BLOCKS_PER_POLL: "2000", USEROP_INDEXER_BLOCK_RANGE: "1000" } });
    await h.service.pollOnce();
    const checkpoints = h.repo.updateChainSync.mock.calls.map((c) => c[1].lastIndexedBlock).filter((v) => v !== undefined) as number[];
    const last = checkpoints[checkpoints.length - 1];
    expect(last).toBeLessThan(5_000);
    expect(last).toBeGreaterThan(1_000);
    await h.service.pollOnce();
    const next = h.repo.updateChainSync.mock.calls.map((c) => c[1].lastIndexedBlock).filter((v) => v !== undefined) as number[];
    expect(next[next.length - 1]).toBeGreaterThan(last);
  });

  it("does not advance the checkpoint when storing a log fails, and records the error", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, logs: () => [makeLog(addr(1), 9_950, 1)] });
    h.repo.upsertIndexedUserOperation.mockRejectedValue(new Error("db down"));
    const summary = await h.service.pollOnce();
    expect(summary.errors).toBe(1);
    expect(h.repo.updateChainSync.mock.calls.some((c) => c[1].lastIndexedBlock !== undefined)).toBe(false);
    expect(h.repo.updateChainSync).toHaveBeenCalledWith(11155111, expect.objectContaining({ lastSyncError: "db down" }));
  });

  it("skips malformed logs but still stores the good ones and advances", async () => {
    const bad = { ...makeLog(addr(1), 9_950, 2), topics: [TOPIC, "0xnothash", pad(addr(1))] };
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, logs: () => [bad, makeLog(addr(1), 9_951, 3)] });
    const summary = await h.service.pollOnce();
    expect(summary.skippedLogs).toBe(1);
    expect(h.repo.upsertIndexedUserOperation).toHaveBeenCalledTimes(1);
    expect(h.repo.updateChainSync.mock.calls.some((c) => c[1].lastIndexedBlock !== undefined)).toBe(true);
  });

  it("refuses to index from an endpoint that reports a different chain", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900 });
    h.repo.listIndexableChains.mockResolvedValue([{ id: 1, chainId: 84532, name: "Base Sepolia", rpcUrl: RPC, isActive: true, lastIndexedBlock: 9_900 } as never]);
    const summary = await h.service.pollOnce();
    expect(summary.errors).toBe(1);
    expect(h.repo.updateChainSync).toHaveBeenCalledWith(84532, expect.objectContaining({ lastSyncError: expect.stringContaining("expected 84532") }));
    expect(h.rpcCalls.some((c) => c.method === "eth_getLogs")).toBe(false);
  });

  it("keeps indexing through a rate-limited primary by using the fallback endpoint", async () => {
    const h = build({ accounts: 2, lastIndexedBlock: 9_900, failFirstOn429: true, logs: () => [makeLog(addr(1), 9_950, 1)] });
    const summary = await h.service.pollOnce();
    expect(summary.errors).toBe(0);
    expect(h.repo.upsertIndexedUserOperation).toHaveBeenCalled();
    expect(h.rpcCalls.filter((c) => c.url === FALLBACK).length).toBeGreaterThan(0);
  });

  it("does not leak the RPC key into lastSyncError", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900 });
    h.repo.listIndexableChains.mockResolvedValue([{ id: 1, chainId: 11155111, name: "x", rpcUrl: "https://dead.indexer-test.example/v2/abc123abc123abc123abc123abc123", isActive: true, lastIndexedBlock: 9_900 } as never]);
    const summary = await h.service.pollOnce();
    expect(summary.errors).toBe(1);
    const stored = h.repo.updateChainSync.mock.calls.map((c) => String(c[1].lastSyncError ?? "")).join(" ");
    expect(stored).not.toContain("abc123abc123");
  });
});

describe("IndexerService.scanRange (webhook hints)", () => {
  it("defers a block that is not confirmed yet", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, head: 10_000 });
    const result = await h.service.scanRange(11155111, 10_000, 10_001);
    expect(result).toMatchObject({ status: "deferred", indexedOps: 0 });
    expect(h.rpcCalls.some((c) => c.method === "eth_getLogs")).toBe(false);
  });

  it("scans a confirmed range, narrows to the hinted address, and leaves the checkpoint alone", async () => {
    const h = build({ accounts: 5, lastIndexedBlock: 9_000, head: 10_000, logs: () => [makeLog(addr(3), 9_500, 11)] });
    const result = await h.service.scanRange(11155111, 9_499, 9_501, [addr(3).toUpperCase().replace("0X", "0x")]);
    expect(result).toMatchObject({ status: "scanned", indexedOps: 1 });
    const call = h.rpcCalls.find((c) => c.method === "eth_getLogs")!;
    expect(call.params[0].topics[2]).toEqual([pad(addr(3))]);
    expect(h.repo.updateChainSync).not.toHaveBeenCalled();
  });

  it("reports a partially confirmed range as deferred after indexing the confirmed part", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_000, head: 10_000, logs: () => [] });
    const result = await h.service.scanRange(11155111, 9_990, 10_050);
    expect(result.status).toBe("deferred");
    expect(result.safeBlock).toBe(9_998);
  });

  it("skips unknown chains and chains without matching accounts", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 9_000 });
    h.repo.findChain.mockResolvedValueOnce(null);
    await expect(h.service.scanRange(999, 1, 2)).resolves.toMatchObject({ status: "skipped" });
    await expect(h.service.scanRange(11155111, 1, 2, [addr(99)])).resolves.toMatchObject({ status: "skipped" });
  });
});

describe("IndexerService catch-up job", () => {
  const noRedis = () => new LeaseLock({ tryLease: async () => "unavailable", releaseLease: async () => undefined } as unknown as RedisService);

  it("keeps going past the per-poll cap until it reaches the safe head (one run closes a long outage)", async () => {
    const h = build({ accounts: 1, lastIndexedBlock: 1_000, head: 20_000, env: { USEROP_INDEXER_MAX_BLOCKS_PER_POLL: "5000" }, lease: noRedis() });
    const [report] = await h.service.catchUp(60_000);
    expect(report.status).toBe("ok");
    expect(report.indexedTo).toBe(20_000 - 2);
    expect(report.rounds).toBeGreaterThanOrEqual(4);
  });

  it("verify sweep re-reads blocks behind the checkpoint and recovers a missed event without moving the checkpoint", async () => {
    const h = build({
      accounts: 1, lastIndexedBlock: 9_998, head: 10_000,
      env: { USEROP_INDEXER_VERIFY_WINDOW_BLOCKS: "600" },
      // An event at 9_700 that an earlier (lagging) node did not return.
      logs: (from, to) => (from <= 9_700 && to >= 9_700 ? [makeLog(addr(1), 9_700, 3)] : []),
      lease: noRedis()
    });
    const [report] = await h.service.catchUp(60_000);
    expect(report.verified).toEqual({ from: 9_998 - 6 - 600 + 1, to: 9_998 - 6 });
    expect(h.repo.upsertIndexedUserOperation).toHaveBeenCalledWith(expect.objectContaining({ hash: hash(3), confirmedBlock: 9_700 }));
    const checkpoints = h.repo.updateChainSync.mock.calls.map((c) => c[1].lastIndexedBlock).filter((v) => v !== undefined);
    expect(Math.min(...checkpoints)).toBeGreaterThanOrEqual(9_998);
  });

  it("reports 'busy' instead of double-indexing when another instance holds the chain lease", async () => {
    const held = new LeaseLock({ tryLease: async () => "held", releaseLease: async () => undefined } as unknown as RedisService);
    const h = build({ accounts: 1, lastIndexedBlock: 1_000, head: 2_000, lease: held });
    const [report] = await h.service.catchUp(60_000);
    expect(report.status).toBe("busy");
    expect(h.rpcCalls.filter((c) => c.method === "eth_getLogs")).toHaveLength(0);
    const summary = await h.service.pollOnce();
    expect(summary.errors).toBe(0);
    expect(h.rpcCalls.filter((c) => c.method === "eth_getLogs")).toHaveLength(0);
  });

  it("publishes userop.confirmed when the indexer is the first to see an operation land", async () => {
    const bus = new InMemoryEventBus();
    const seen: AaEvent[] = [];
    bus.subscribe((e) => seen.push(e));
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, logs: () => [makeLog(addr(1), 9_950, 4)], events: bus });
    h.repo.upsertIndexedUserOperation.mockResolvedValue({ changed: true, statusChanged: true });
    await h.service.pollOnce();
    expect(seen).toEqual([expect.objectContaining({ type: "userop.confirmed", userOpHash: hash(4), blockNumber: 9_950, source: "indexer" })]);
    seen.length = 0;
    h.repo.upsertIndexedUserOperation.mockResolvedValue({ changed: true, statusChanged: false });
    await h.service.pollOnce();
    expect(seen).toHaveLength(0);
  });

  it("skips logs whose data is not well-formed hex instead of failing the chain", async () => {
    const bad = { ...makeLog(addr(1), 9_950, 5), data: "0xzz" };
    const h = build({ accounts: 1, lastIndexedBlock: 9_900, logs: () => [bad] });
    const summary = await h.service.pollOnce();
    expect(summary.errors).toBe(0);
    expect(summary.skippedLogs).toBe(1);
  });
});

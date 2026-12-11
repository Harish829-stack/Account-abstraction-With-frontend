import { RpcGateway, loadRpcGatewayConfig, setRpcGatewayForTests, type FetchLike } from "../src/common/rpc";
import { InMemoryEventBus, type AaEvent } from "../src/events/event-bus";
import { ReceiptsRepository } from "../src/receipts/receipts.repository";
import { ReceiptsService, backoffMs } from "../src/receipts/receipts.service";

const RPC = "https://rpc.tracker.example";
const BUNDLER = "https://bundler.tracker.example";
const HASH = `0x${"ab".repeat(32)}`;
const TX = `0x${"cd".repeat(32)}`;
const NOW = new Date("2026-12-01T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

interface Behaviour {
  receipt?: unknown | "boom";
  logs?: unknown[] | "boom";
  byHash?: unknown | "boom";
  head?: number;
}

function setup(b: Behaviour, opOver: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  Object.assign(process.env, { USEROP_RECEIPT_STALE_MINUTES: "20", USEROP_RECEIPT_HARD_DEADLINE_MINUTES: "60", ...env });
  const calls: Array<{ url: string; method: string; params: any[] }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url, method, params });
    const reply = (value: unknown) => {
      if (value === "boom") throw new TypeError("fetch failed");
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: value ?? null }) };
    };
    if (method === "eth_getUserOperationReceipt") return reply(b.receipt);
    if (method === "eth_getUserOperationByHash") return reply(b.byHash);
    if (method === "eth_blockNumber") return reply(`0x${(b.head ?? 100_000).toString(16)}`);
    if (method === "eth_getLogs") return reply(b.logs ?? []);
    return reply(null);
  };
  setRpcGatewayForTests(new RpcGateway(loadRpcGatewayConfig({ RPC_PROVIDER_RPS: "custom=1000", RPC_MAX_ATTEMPTS: "1" }), { fetch: fetchImpl, sleep: async () => undefined, random: () => 0.5 }));

  const op = {
    hash: HASH, chainId: 11155111, status: "pending", createdAt: minutesAgo(1), trackAttempts: 0,
    smartAccount: { address: "0x00000000000000000000000000000000000000AA", ownerEoa: "0x00000000000000000000000000000000000000BB" },
    chain: { rpcUrl: RPC, bundlerUrl: BUNDLER },
    ...opOver
  };
  const repo = {
    listDue: jest.fn().mockResolvedValue([op]),
    lease: jest.fn().mockResolvedValue(true),
    settle: jest.fn().mockResolvedValue(true),
    drop: jest.fn().mockResolvedValue(true),
    reschedule: jest.fn().mockResolvedValue({ count: 1 })
  };
  const bus = new InMemoryEventBus();
  const events: AaEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const service = new ReceiptsService(repo as unknown as ReceiptsRepository, bus);
  return { service, repo, events, calls };
}

describe("UserOperation tracker", () => {
  it("settles from the bundler receipt and publishes userop.confirmed with the owner", async () => {
    const { service, repo, events } = setup({ receipt: { success: true, receipt: { transactionHash: TX, blockNumber: "0x10" } } });
    await expect(service.pollOnce(NOW)).resolves.toEqual(expect.objectContaining({ confirmed: 1 }));
    expect(repo.settle).toHaveBeenCalledWith(expect.objectContaining({ hash: HASH, status: "confirmed", txHash: TX, confirmedBlock: 16 }));
    expect(events).toEqual([expect.objectContaining({ type: "userop.confirmed", owner: "0x00000000000000000000000000000000000000bb", userOpHash: HASH })]);
  });

  it("a failed on-chain execution is 'reverted'", async () => {
    const { service, repo } = setup({ receipt: { success: false, receipt: { transactionHash: TX, blockNumber: 5 } } });
    await service.pollOnce(NOW);
    expect(repo.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "reverted", confirmedBlock: 5 }));
  });

  it("finds it in EntryPoint logs when the bundler is down, searching back to about when it was submitted", async () => {
    const log = { blockNumber: "0x186a0", transactionHash: TX, data: `0x${"0".repeat(64)}${"0".repeat(63)}1`, topics: [] };
    const { service, repo, calls } = setup({ receipt: "boom", logs: [log], head: 100_000 }, { createdAt: minutesAgo(40) });
    await service.pollOnce(NOW);
    expect(repo.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "confirmed", txHash: TX }));
    const ranges = calls.filter((c) => c.method === "eth_getLogs").map((c) => Number(BigInt(c.params[0].fromBlock)));
    // 40 min at 12s blocks = 200 blocks + 64 margin, well past the old fixed 150.
    expect(Math.min(...ranges)).toBe(100_000 - 264);
  });

  it("keeps waiting while the bundler still holds it, with growing backoff", async () => {
    const { service, repo } = setup({ receipt: null, byHash: { userOperation: {} } }, { createdAt: minutesAgo(30), trackAttempts: 3 });
    await expect(service.pollOnce(NOW)).resolves.toEqual(expect.objectContaining({ pending: 1 }));
    expect(repo.drop).not.toHaveBeenCalled();
    const next = (repo.reschedule.mock.calls[0][1] as Date).getTime() - NOW.getTime();
    expect(next).toBeGreaterThanOrEqual(0.8 * 80_000);
    expect(next).toBeLessThanOrEqual(1.2 * 80_000);
  });

  it("drops it after the soft deadline when neither the bundler nor the chain knows it", async () => {
    const { service, repo, events } = setup({ receipt: null, byHash: null }, { createdAt: minutesAgo(25) });
    await expect(service.pollOnce(NOW)).resolves.toEqual(expect.objectContaining({ dropped: 1 }));
    expect(repo.drop).toHaveBeenCalledWith(HASH, expect.stringMatching(/not in the bundler mempool and not on chain/));
    expect(events[0]).toEqual(expect.objectContaining({ type: "userop.dropped" }));
  });

  it("does NOT drop early when the bundler cannot be reached (that is not evidence it is gone)", async () => {
    const { service, repo } = setup({ receipt: "boom", byHash: "boom" }, { createdAt: minutesAgo(25) });
    await service.pollOnce(NOW);
    expect(repo.drop).not.toHaveBeenCalled();
    expect(repo.reschedule).toHaveBeenCalledWith(HASH, expect.any(Date), expect.stringMatching(/bundler receipt/));
  });

  it("always ends at the hard deadline, even if the bundler is unreachable or still holds it (the stuck 0xd99b case)", async () => {
    const unreachable = setup({ receipt: "boom", byHash: "boom" }, { createdAt: minutesAgo(61) });
    await unreachable.service.pollOnce(NOW);
    expect(unreachable.repo.drop).toHaveBeenCalledWith(HASH, expect.stringMatching(/could not be confirmed within 61 min/));

    const queued = setup({ receipt: null, byHash: { userOperation: {} } }, { createdAt: minutesAgo(61) });
    await queued.service.pollOnce(NOW);
    expect(queued.repo.drop).toHaveBeenCalledWith(HASH, expect.stringMatching(/bundler still holds it/));
  });

  it("one broken operation does not stop the batch", async () => {
    const { service, repo } = setup({ receipt: { success: true, receipt: { transactionHash: TX, blockNumber: "0x1" } } });
    const second = { ...(await repo.listDue())[0], hash: `0x${"ee".repeat(32)}` };
    repo.listDue.mockResolvedValue([{ ...second, hash: `0x${"ff".repeat(32)}` }, second]);
    repo.settle.mockRejectedValueOnce(new Error("db hiccup")).mockResolvedValueOnce(true);
    const summary = await service.pollOnce(NOW);
    expect(summary.scanned).toBe(2);
    expect(repo.settle).toHaveBeenCalledTimes(2);
    expect(repo.reschedule).toHaveBeenCalledWith(`0x${"ff".repeat(32)}`, expect.any(Date), "db hiccup");
  });

  it("skips operations another worker leased", async () => {
    const { service, repo, calls } = setup({ receipt: null });
    repo.lease.mockResolvedValue(false);
    await expect(service.pollOnce(NOW)).resolves.toEqual(expect.objectContaining({ scanned: 0 }));
    expect(calls).toHaveLength(0);
  });

  it("does not publish when another writer settled it first", async () => {
    const { service, repo, events } = setup({ receipt: { success: true, receipt: { transactionHash: TX, blockNumber: "0x1" } } });
    repo.settle.mockResolvedValue(false);
    await service.pollOnce(NOW);
    expect(events).toHaveLength(0);
  });

  it("backoff is exponential, capped and jittered", () => {
    expect(backoffMs(0, 10_000, 300_000, () => 0.5)).toBe(10_000);
    expect(backoffMs(3, 10_000, 300_000, () => 0.5)).toBe(80_000);
    expect(backoffMs(20, 10_000, 300_000, () => 0.5)).toBe(300_000);
    expect(backoffMs(3, 10_000, 300_000, () => 0)).toBe(64_000);
  });
});

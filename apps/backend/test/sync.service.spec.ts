import { SyncService } from "../src/sync/sync.service";
import type { ResourceTag } from "../src/common/action-tags";

const ADDRESS = "0x00000000000000000000000000000000000000a1";
const CHAIN = { chainId: 11155111, isActive: true, rpcUrl: "http://rpc", contracts: [{ key: "usdcToken", address: "0x00000000000000000000000000000000000000c1" }] };

interface Read { resources: ResourceTag[]; at: number }
interface ReadResult { ledger: { ethBalanceWei?: string }; market: { aaveApyBps?: number; ethPriceUsd?: string }; block?: number }

function setup(opts: { cooldown?: string; blocks?: number[]; confirmedBlock?: number; account?: unknown; chain?: unknown } = {}) {
  process.env.ACCOUNT_SYNC_COOLDOWN_MS = opts.cooldown ?? "60";
  process.env.SYNC_LAG_DELAY_MS = "5";
  process.env.SYNC_DEBOUNCE_MS = "5";
  process.env.SYNC_LAG_RETRIES = "3";
  process.env.SYNC_CHAIN_CACHE_MS = "0";
  const reads: Read[] = [];
  const blocks = [...(opts.blocks ?? [10])];
  const reader = {
    readResources: jest.fn(async (_rpc: string, _a: string, _v: string, _c: unknown, resources: ReadonlySet<ResourceTag>): Promise<ReadResult> => {
      reads.push({ resources: [...resources], at: Date.now() });
      const block = blocks.length > 1 ? blocks.shift()! : blocks[0];
      return { ledger: { ethBalanceWei: "1" }, market: {}, block };
    })
  };
  const repo = {
    findChainWithContracts: jest.fn(async () => ("chain" in opts ? opts.chain : CHAIN)),
    findSmartAccount: jest.fn(async () => ("account" in opts ? opts.account : { id: 7 })),
    findConfirmedBlockByTx: jest.fn(async () => opts.confirmedBlock),
    updateLedgerGuarded: jest.fn(async () => ({ applied: ["eth"], skipped: [] })),
    upsertChainMarketData: jest.fn(async () => undefined)
  };
  const service = new SyncService(repo as never, reader as never);
  return { service, reader, repo, reads };
}

describe("SyncService: one batched read per account, however many triggers", () => {
  it("merges a burst of triggers (all tags, many callers) into a single read", async () => {
    const { service, reader } = setup();
    await Promise.all([
      service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC"),
      service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE"),
      service.syncAccount(ADDRESS, CHAIN.chainId, "USDC_BALANCE"),
      service.syncAccountTags(ADDRESS, CHAIN.chainId, ["SWAP", "FULL_SYNC"])
    ]);
    expect(reader.readResources).toHaveBeenCalledTimes(1);
    expect(new Set(reader.readResources.mock.calls[0][4]).size).toBe(7);
  });

  it("a full sync is one read of seven resources, not seven syncs", async () => {
    const { service, reader } = setup();
    await service.syncAccountTags(ADDRESS, CHAIN.chainId, ["FULL_SYNC"]);
    expect(reader.readResources).toHaveBeenCalledTimes(1);
  });

  it("triggers that arrive during a read get ONE follow-up read with everything they asked for", async () => {
    const { service, reader, reads } = setup();
    let release!: () => void;
    reader.readResources.mockImplementationOnce(async (_r, _a, _v, _c, resources) => {
      reads.push({ resources: [...resources], at: Date.now() });
      await new Promise<void>((resolve) => { release = resolve; });
      return { ledger: { ethBalanceWei: "1" }, market: {}, block: 10 };
    });
    const first = service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE");
    await new Promise((r) => setTimeout(r, 40));
    let secondDone = false;
    const second = service.syncAccount(ADDRESS, CHAIN.chainId, "USDC_BALANCE").then(() => { secondDone = true; });
    const third = service.syncAccount(ADDRESS, CHAIN.chainId, "AAVE_POSITION");
    release();
    await first;
    expect(secondDone).toBe(false); // the first read started before these triggers; they wait for a read that starts after them
    await Promise.all([second, third]);
    expect(reads).toHaveLength(2);
    expect(reads[0].resources).toEqual(["ETH_BALANCE"]);
    expect(reads[1].resources.sort()).toEqual(["AAVE_POSITION", "USDC_BALANCE"]);
  });

  it("a transaction hash does not bypass the cooldown (no RPC amplification by repeated hashes)", async () => {
    const { service, reads } = setup({ cooldown: "80" });
    await service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE");
    const finished = Date.now();
    await Promise.all([
      service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE", "0x" + "11".repeat(32)),
      service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE", "0x" + "22".repeat(32)),
      service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE", "0x" + "33".repeat(32))
    ]);
    expect(reads).toHaveLength(2);
    expect(reads[1].at - finished).toBeGreaterThanOrEqual(60);
  });

  it("waits for a node that is behind the transaction's block instead of storing a pre-transaction balance", async () => {
    const { service, reader, repo } = setup({ blocks: [99, 99, 101], confirmedBlock: 100 });
    await service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE", "0x" + "11".repeat(32));
    expect(reader.readResources).toHaveBeenCalledTimes(3);
    expect(repo.updateLedgerGuarded).toHaveBeenCalledTimes(1);
    expect(repo.updateLedgerGuarded).toHaveBeenCalledWith(7, expect.anything(), 101);
  });

  it("keeps the stored values when the node never catches up, and still resolves", async () => {
    const { service, reader, repo } = setup({ blocks: [99], confirmedBlock: 100 });
    await expect(service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE", "0x" + "11".repeat(32))).resolves.toBeUndefined();
    expect(reader.readResources).toHaveBeenCalledTimes(4); // first read + 3 retries
    expect(repo.updateLedgerGuarded).not.toHaveBeenCalled();
  });

  it("a failing read never rejects the caller and never wedges the account", async () => {
    const { service, reader, repo } = setup();
    reader.readResources.mockRejectedValueOnce(new Error("rpc down"));
    await expect(service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE")).resolves.toBeUndefined();
    expect(repo.updateLedgerGuarded).not.toHaveBeenCalled();
    await service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE");
    expect(repo.updateLedgerGuarded).toHaveBeenCalledTimes(1);
  });

  it("does not read the chain for an unknown account or an inactive chain", async () => {
    const unknown = setup({ account: null });
    await unknown.service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC");
    expect(unknown.reader.readResources).not.toHaveBeenCalled();
    const inactive = setup({ chain: { ...CHAIN, isActive: false } });
    await inactive.service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC");
    expect(inactive.reader.readResources).not.toHaveBeenCalled();
  });

  it("different accounts and chains are independent", async () => {
    const { service, reader } = setup();
    await Promise.all([
      service.syncAccount(ADDRESS, 1, "ETH_BALANCE"),
      service.syncAccount(ADDRESS, 2, "ETH_BALANCE"),
      service.syncAccount("0x00000000000000000000000000000000000000b2", 1, "ETH_BALANCE")
    ]);
    expect(reader.readResources).toHaveBeenCalledTimes(3);
  });

  it("never loses a request that arrives right as a round finishes", async () => {
    const { service, reader } = setup({ cooldown: "0" });
    for (let i = 0; i < 25; i += 1) await service.syncAccount(ADDRESS, CHAIN.chainId, "ETH_BALANCE");
    expect(reader.readResources).toHaveBeenCalledTimes(25);
    // and a burst fired from inside the continuation of the previous caller
    let chained = 0;
    const chain = async (n: number): Promise<void> => { if (n === 0) return; await service.syncAccount(ADDRESS, CHAIN.chainId, "USDC_BALANCE"); chained += 1; return chain(n - 1); };
    await chain(10);
    expect(chained).toBe(10);
  });

  it("writes market data without touching the ledger guard", async () => {
    const { service, reader, repo } = setup();
    reader.readResources.mockResolvedValueOnce({ ledger: {}, market: { aaveApyBps: 5 }, block: 3 });
    await service.syncAccount(ADDRESS, CHAIN.chainId, "MARKET_PRICES");
    expect(repo.upsertChainMarketData).toHaveBeenCalledWith(CHAIN.chainId, { aaveApyBps: 5 });
    expect(repo.updateLedgerGuarded).not.toHaveBeenCalled();
  });
});

describe("SyncService: pushes only real changes", () => {
  it("publishes balance.changed to the owner when a field changed, and nothing when it did not", async () => {
    const publish = jest.fn(async () => undefined);
    const { repo, reader } = setup();
    const service = new SyncService({ ...repo, findSmartAccount: jest.fn(async () => ({ id: 7, ownerEoa: "0x00000000000000000000000000000000000000aa" })), updateLedgerGuarded: jest.fn()
      .mockResolvedValueOnce({ applied: ["eth"], skipped: [], changed: ["ethBalanceWei"] })
      .mockResolvedValueOnce({ applied: ["eth"], skipped: [], changed: [] }) } as never, reader as never, { publish } as never);
    await service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC");
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: "balance.changed", chainId: CHAIN.chainId, account: ADDRESS, owner: "0x00000000000000000000000000000000000000aa", changed: ["ethBalanceWei"] }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC");
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe("SyncService: market data push", () => {
  it("publishes market.changed only when a price or rate actually changed", async () => {
    const publish = jest.fn(async () => undefined);
    const { repo, reader } = setup();
    reader.readResources.mockResolvedValue({ ledger: {}, market: { ethPriceUsd: "3000", aaveApyBps: 500 }, block: 5 });
    const previous = jest.fn()
      .mockResolvedValueOnce({ ethPriceUsd: "2900", aaveApyBps: 500 })
      .mockResolvedValueOnce({ ethPriceUsd: "3000", aaveApyBps: 500 });
    const service = new SyncService({ ...repo, getChainMarketData: previous } as never, reader as never, { publish } as never);
    await service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC");
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: "market.changed", chainId: CHAIN.chainId, changed: ["ethPriceUsd"] }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await service.syncAccount(ADDRESS, CHAIN.chainId, "FULL_SYNC");
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

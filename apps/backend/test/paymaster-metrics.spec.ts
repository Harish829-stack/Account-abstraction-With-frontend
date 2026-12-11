import { Registry } from "@prometheus-io/client";
import { Interface, getAddress, parseEther } from "ethers";
import { PaymasterMetricsService, MAX_TOKENS_PER_CHAIN } from "../src/metrics/paymaster-metrics.service";

const NOW = 1_800_000_000;
const PM = "0x" + "11".repeat(20);
const NATIVE_FEED = "0x" + "aa".repeat(20);
const TOKEN = "0x" + "bb".repeat(20);
const TOKEN_FEED = "0x" + "cc".repeat(20);
const pm = new Interface([
  "function getDeposit() view returns (uint256)", "function nativeUsdFeed() view returns (address)",
  "function supportedTokenCount() view returns (uint256)", "function supportedTokens(uint256) view returns (address)",
  "function tokenConfigs(address) view returns (bool,uint8,uint8,address,uint256)"
]);
const feed = new Interface(["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);

function chain(over: Record<string, unknown> = {}) {
  return { chainId: 84532, rpcUrl: "http://rpc", contracts: [{ address: PM }], ...over };
}
const prisma = (chains: unknown[]) => ({ chain: { findMany: jest.fn().mockResolvedValue(chains) } }) as never;

/** Fake chain: answers by (to, selector). */
function fakeEth(opts: { tokenEnabled?: boolean; feedUpdatedAgo?: number; count?: number; fail?: boolean } = {}) {
  const { tokenEnabled = true, feedUpdatedAgo = 120, count = 1, fail = false } = opts;
  return jest.fn(async (_url: string, to: string, data: string) => {
    if (fail) throw new Error("rpc down");
    if (to === PM) {
      const name = pm.parseTransaction({ data })!.name;
      if (name === "getDeposit") return pm.encodeFunctionResult("getDeposit", [parseEther("0.25")]);
      if (name === "nativeUsdFeed") return pm.encodeFunctionResult("nativeUsdFeed", [NATIVE_FEED]);
      if (name === "supportedTokenCount") return pm.encodeFunctionResult("supportedTokenCount", [count]);
      if (name === "supportedTokens") return pm.encodeFunctionResult("supportedTokens", [TOKEN]);
      return pm.encodeFunctionResult("tokenConfigs", [tokenEnabled, 6, 8, TOKEN_FEED, 0]);
    }
    return feed.encodeFunctionResult("latestRoundData", [1, 1, 1, NOW - feedUpdatedAgo, 1]);
  });
}

async function scrape(reg: Registry) {
  const out: Record<string, number> = {};
  for (const line of (await reg.metrics()).split("\n")) {
    const m = /^([a-z_]+(?:\{[^}]*\})?) (\S+)$/.exec(line);
    if (m && !line.startsWith("#")) out[m[1]] = Number(m[2]);
  }
  return out;
}
const make = (p: unknown, eth: jest.Mock, ttl = 300_000) => {
  const reg = new Registry();
  const svc = new PaymasterMetricsService(p as never, ttl, reg, eth, () => NOW);
  svc.register(reg);
  return { svc, reg };
};

describe("PaymasterMetricsService", () => {
  it("reports deposit and feed ages for chains with a paymaster", async () => {
    const { reg } = make(prisma([chain()]), fakeEth({ feedUpdatedAgo: 120 }));
    const m = await scrape(reg);
    expect(m['paymaster_metrics_up{chain_id="84532"}']).toBe(1);
    expect(m['paymaster_deposit_eth{chain_id="84532"}']).toBeCloseTo(0.25);
    expect(m['paymaster_native_feed_age_seconds{chain_id="84532"}']).toBe(120);
    expect(m[`paymaster_token_feed_age_seconds{chain_id="84532",token="${getAddress(TOKEN)}"}`]).toBe(120);
  });

  it("skips paused tokens and chains without a paymaster (no RPC for them)", async () => {
    const eth = fakeEth({ tokenEnabled: false });
    const { reg } = make(prisma([chain(), chain({ chainId: 1, contracts: [] })]), eth);
    const m = await scrape(reg);
    expect(Object.keys(m).some((k) => k.startsWith("paymaster_token_feed_age_seconds"))).toBe(false);
    expect(Object.keys(m).some((k) => k.includes('chain_id="1"'))).toBe(false);
  });

  it("marks the chain down (up=0) and keeps going when RPC fails", async () => {
    const { reg } = make(prisma([chain()]), fakeEth({ fail: true }));
    const m = await scrape(reg);
    expect(m['paymaster_metrics_up{chain_id="84532"}']).toBe(0);
    expect(Object.keys(m).some((k) => k.startsWith("paymaster_deposit_eth"))).toBe(false);
  });

  it("caches within the ttl and shares one load between concurrent scrapes", async () => {
    const eth = fakeEth();
    const { svc } = make(prisma([chain()]), eth);
    await Promise.all([svc.snapshot(1000), svc.snapshot(1000)]);
    const calls = eth.mock.calls.length;
    await svc.snapshot(1000 + 299_000);
    expect(eth.mock.calls.length).toBe(calls);
    await svc.snapshot(1000 + 301_000);
    expect(eth.mock.calls.length).toBeGreaterThan(calls);
  });

  it("bounds RPC calls per chain", async () => {
    const eth = fakeEth({ count: 50 });
    const { svc } = make(prisma([chain()]), eth);
    await svc.snapshot();
    expect(eth.mock.calls.length).toBeLessThanOrEqual(2 + 2 + MAX_TOKENS_PER_CHAIN * 3);
  });

  it("serves the last good snapshot when the database errors", async () => {
    const findMany = jest.fn().mockResolvedValueOnce([chain()]).mockRejectedValue(new Error("db down"));
    const { svc } = make({ chain: { findMany } }, fakeEth(), 0);
    const first = await svc.snapshot(1);
    const second = await svc.snapshot(2);
    expect(second).toEqual(first);
  });
});

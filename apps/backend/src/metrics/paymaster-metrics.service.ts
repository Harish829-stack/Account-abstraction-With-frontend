import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { Gauge, type Registry } from "@prometheus-io/client";
import { Interface, formatEther } from "ethers";
import { jsonRpcCall } from "../common/json-rpc";
import { PrismaService } from "../prisma/prisma.service";
import { registry as defaultRegistry } from "./metrics";

const PAYMASTER = new Interface([
  "function getDeposit() view returns (uint256)",
  "function nativeUsdFeed() view returns (address)",
  "function supportedTokenCount() view returns (uint256)",
  "function supportedTokens(uint256) view returns (address)",
  "function tokenConfigs(address) view returns (bool enabled, uint8 decimals, uint8 feedDecimals, address tokenUsdFeed, uint256 minTokenPriceUsd)"
]);
const FEED = new Interface([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"
]);

/** Most tokens read per chain, so one scrape stays a handful of RPC calls however many tokens are registered. */
export const MAX_TOKENS_PER_CHAIN = 5;
export type EthCall = (rpcUrl: string, to: string, data: string) => Promise<string | null>;

export interface PaymasterChainSnapshot {
  chainId: number;
  ok: boolean;
  depositEth?: number;
  nativeFeedAgeSeconds?: number;
  tokenFeedAgeSeconds: Array<{ token: string; ageSeconds: number }>;
}

const defaultEthCall: EthCall = (rpcUrl, to, data) => jsonRpcCall<string>(rpcUrl, "eth_call", [{ to, data }, "latest"], 8_000);

/**
 * Paymaster health from the chain: EntryPoint deposit (when it runs out every sponsored operation fails) and the age of the
 * Chainlink feeds the paymaster prices with (when they go stale the paymaster rejects or falls back).
 *
 * RPC is the scarcest resource here, so this never polls: it reads only when /metrics is scraped, at most once per `ttlMs`
 * per process (default 5 minutes, single-flight), through the shared RPC gateway, and at most 2 + 2 x MAX_TOKENS_PER_CHAIN
 * eth_calls per chain with a paymaster. Chains without a registered paymaster cost nothing. With /metrics disabled (no
 * METRICS_TOKEN) nothing is ever read.
 */
@Injectable()
export class PaymasterMetricsService implements OnModuleInit {
  private readonly logger = new Logger(PaymasterMetricsService.name);
  private cache: { at: number; value: PaymasterChainSnapshot[] } | undefined;
  private inflight: Promise<PaymasterChainSnapshot[] | undefined> | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ttlMs = 300_000,
    private readonly reg: Registry = defaultRegistry,
    private readonly ethCall: EthCall = defaultEthCall,
    private readonly nowSeconds: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  onModuleInit(): void {
    if (process.env.PAYMASTER_METRICS_ENABLED === "false") return;
    this.register(this.reg);
  }

  register(reg: Registry): void {
    const snapshot = () => this.snapshot();
    const gauge = (name: string, help: string, labelNames: string[], fill: (g: Gauge<string>, s: PaymasterChainSnapshot) => void) =>
      new Gauge({
        name, help, labelNames, registers: [reg],
        async collect() {
          for (const chain of (await snapshot()) ?? []) fill(this as Gauge<string>, chain);
        }
      });
    gauge("paymaster_metrics_up", "1 when the paymaster on this chain could be read on the last refresh, 0 when the RPC reads failed", ["chain_id"],
      (g, s) => g.set({ chain_id: String(s.chainId) }, s.ok ? 1 : 0));
    gauge("paymaster_deposit_eth", "Native-token balance the paymaster has deposited in the EntryPoint (in whole units)", ["chain_id"],
      (g, s) => { if (s.depositEth !== undefined) g.set({ chain_id: String(s.chainId) }, s.depositEth); });
    gauge("paymaster_native_feed_age_seconds", "Seconds since the paymaster's native/USD Chainlink feed last updated", ["chain_id"],
      (g, s) => { if (s.nativeFeedAgeSeconds !== undefined) g.set({ chain_id: String(s.chainId) }, s.nativeFeedAgeSeconds); });
    gauge("paymaster_token_feed_age_seconds", "Seconds since an enabled payment token's Chainlink feed last updated", ["chain_id", "token"],
      (g, s) => { for (const t of s.tokenFeedAgeSeconds) g.set({ chain_id: String(s.chainId), token: t.token }, t.ageSeconds); });
  }

  async snapshot(now = Date.now()): Promise<PaymasterChainSnapshot[] | undefined> {
    if (this.cache && now - this.cache.at < this.ttlMs) return this.cache.value;
    this.inflight ??= this.load(now).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private async load(now: number): Promise<PaymasterChainSnapshot[] | undefined> {
    try {
      const chains = await this.prisma.chain.findMany({
        where: { isActive: true, viewOnly: false, rpcUrl: { not: "" } },
        select: { chainId: true, rpcUrl: true, contracts: { where: { key: "paymaster" }, select: { address: true } } },
        orderBy: { chainId: "asc" }
      });
      const targets = chains.filter((c) => c.contracts[0]?.address);
      const value = await Promise.all(targets.map((c) => this.readChain(c.chainId, c.rpcUrl, c.contracts[0].address)));
      this.cache = { at: now, value };
      return value;
    } catch (error) {
      this.logger.warn(`paymaster metrics unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return this.cache?.value;
    }
  }

  private async readChain(chainId: number, rpcUrl: string, paymaster: string): Promise<PaymasterChainSnapshot> {
    const out: PaymasterChainSnapshot = { chainId, ok: true, tokenFeedAgeSeconds: [] };
    const now = this.nowSeconds();
    const call = async (to: string, iface: Interface, fn: string, args: unknown[] = []) => {
      const raw = await this.ethCall(rpcUrl, to, iface.encodeFunctionData(fn, args));
      if (!raw || raw === "0x") throw new Error(`${fn} returned no data`);
      return iface.decodeFunctionResult(fn, raw);
    };
    const feedAge = async (feed: string) => Math.max(0, now - Number((await call(feed, FEED, "latestRoundData"))[3]));
    try {
      out.depositEth = Number(formatEther((await call(paymaster, PAYMASTER, "getDeposit"))[0]));
      out.nativeFeedAgeSeconds = await feedAge((await call(paymaster, PAYMASTER, "nativeUsdFeed"))[0]);
      const count = Math.min(Number((await call(paymaster, PAYMASTER, "supportedTokenCount"))[0]), MAX_TOKENS_PER_CHAIN);
      for (let i = 0; i < count; i++) {
        const token = (await call(paymaster, PAYMASTER, "supportedTokens", [i]))[0] as string;
        const cfg = await call(paymaster, PAYMASTER, "tokenConfigs", [token]);
        if (!cfg[0]) continue; // paused tokens are not priced, their feed age does not matter
        out.tokenFeedAgeSeconds.push({ token, ageSeconds: await feedAge(cfg[3] as string) });
      }
    } catch (error) {
      out.ok = false;
      this.logger.warn(`paymaster read failed on chain ${chainId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return out;
  }
}

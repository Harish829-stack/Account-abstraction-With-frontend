import { keccak256 } from "ethers";
import { TokenBucket } from "./bucket";
import { CircuitBreaker } from "./breaker";
import { ResponseCache, cachePolicy } from "./cache";
import { classifyRpcFailure, isDeniedMethod, isWriteMethod } from "./classify";
import { providerOf } from "./config";
import {
  RpcError,
  type Clock,
  type FetchLike,
  type PoolStatus,
  type RpcCallOptions,
  type RpcGatewayConfig,
  type Sleep,
  type UpstreamStatus
} from "./types";

export interface RpcLogRecord {
  address: string;
  blockNumber: string;
  blockHash?: string;
  transactionHash: string;
  logIndex?: string;
  data: string;
  topics: string[];
  removed?: boolean;
}

export interface LogsFilter {
  address?: string | string[];
  topics?: Array<string | string[] | null>;
  fromBlock: number;
  toBlock: number;
}

interface Deps {
  fetch: FetchLike;
  now: Clock;
  sleep: Sleep;
  random: () => number;
}

const LOGS_CAP_TTL_MS = 10 * 60_000;
const UNSUPPORTED_TTL_MS = 10 * 60_000;
const BLOCK_FRESH_MS = 60_000;
/**
 * Text a node returns when it already holds exactly this signed payload. "nonce too low" is deliberately NOT here:
 * it also means a *different* transaction with the same nonce won, so it must surface as ambiguous, not success.
 */
const ALREADY_KNOWN = /already known|known transaction|already imported|already exists|already in (?:the )?mempool|duplicate/i;

class Upstream {
  readonly provider: string;
  readonly breaker: CircuitBreaker;
  inflight = 0;
  requests = 0;
  failures = 0;
  ewmaErrors = 0;
  ewmaLatencyMs: number | null = null;
  lastBlock: number | null = null;
  lastBlockAt = 0;
  logsMaxRange: number | null = null;
  logsLearnedAt = 0;
  lastErrorKind: RpcError["kind"] | null = null;
  /** Set when the member answered eth_chainId with the wrong network. Such a member is never used. */
  wrongChain: number | null = null;
  readonly unsupported = new Map<string, number>();

  constructor(
    /** Never logged or exposed: it carries the API key. */
    readonly url: string,
    readonly bucket: TokenBucket,
    config: RpcGatewayConfig,
    now: Clock
  ) {
    this.provider = providerOf(url);
    this.breaker = new CircuitBreaker({
      failureThreshold: config.breakerFailureThreshold,
      cooldownMs: config.breakerCooldownMs,
      maxCooldownMs: config.breakerMaxCooldownMs
    }, now);
  }

  logsCap(now: number): number | null {
    if (this.logsMaxRange === null) return null;
    if (now - this.logsLearnedAt > LOGS_CAP_TTL_MS) {
      this.logsMaxRange = null;
      return null;
    }
    return this.logsMaxRange;
  }

  supports(method: string, now: number): boolean {
    const until = this.unsupported.get(method);
    if (until === undefined) return true;
    if (until <= now) {
      this.unsupported.delete(method);
      return true;
    }
    return false;
  }
}

interface Pool {
  chain: string;
  members: Upstream[];
}

/**
 * One front door for every JSON-RPC call the backend makes.
 *
 * Reads: pick the healthiest upstream, fail over on rate limits / 5xx / timeouts, respect a per-provider
 * request budget, dedupe identical in-flight requests and cache only data that cannot meaningfully change.
 * Writes: never retried on the same upstream after an unclear failure; the result is reported as ambiguous
 * so the caller can reconcile instead of double-sending.
 * Deterministic failures (reverts, bad params) are returned straight away and never retried.
 */
export class RpcGateway {
  private readonly pools = new Map<string, Pool>();
  private readonly upstreams = new Map<string, Upstream>();
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly cache: ResponseCache;
  private readonly deps: Deps;

  constructor(private readonly config: RpcGatewayConfig, deps: Partial<Deps> = {}) {
    this.deps = {
      fetch: deps.fetch ?? ((url, init) => (globalThis.fetch as unknown as FetchLike)(url, init)),
      now: deps.now ?? (() => Date.now()),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      random: deps.random ?? Math.random
    };
    this.cache = new ResponseCache(config.cacheMaxEntries, this.deps.now);
  }

  /** Declares a chain's upstreams. `primaryUrl` is also the key callers pass to `call`. */
  registerPool(primaryUrl: string, fallbackUrls: string[] = [], chain = "chain"): void {
    const urls = [primaryUrl, ...fallbackUrls].filter((url, index, all) => url && all.indexOf(url) === index);
    if (urls.length === 0) return;
    this.pools.set(primaryUrl, { chain, members: urls.map((url) => this.upstreamFor(url)) });
  }

  async call<T>(url: string, method: string, params: unknown[], options: RpcCallOptions = {}): Promise<T | null> {
    if (isDeniedMethod(method)) throw new RpcError(`${method} is not allowed`, "denied", method);
    const write = isWriteMethod(method);
    const deadline = this.deps.now() + (options.timeoutMs ?? this.config.timeoutMs);

    if (!this.config.enabled) return this.passthrough<T>(url, method, params, deadline);

    const key = `${url}|${method}|${JSON.stringify(params)}`;
    const policy = options.noCache || write ? null : cachePolicy(method, params);
    if (policy) {
      const hit = this.cache.get(key);
      if (hit.hit) return hit.value as T | null;
    }
    if (write) return this.execute<T>(this.poolFor(url), method, params, deadline, options);

    // Identical reads issued at the same moment share one upstream request.
    const existing = this.inflight.get(key) as Promise<T | null> | undefined;
    if (existing) return existing;
    const promise = this.execute<T>(this.poolFor(url), method, params, deadline).then((value) => {
      if (policy && (value !== null || policy.cacheNull)) this.cache.set(key, value, policy.ttlMs);
      return value;
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * eth_getLogs over any block range. Splits into windows the upstreams accept, learns each upstream's
   * limit from its error messages, and de-duplicates logs that appear on both sides of a split.
   */
  async getLogs(url: string, filter: LogsFilter, options: RpcCallOptions = {}): Promise<RpcLogRecord[]> {
    if (filter.toBlock < filter.fromBlock) return [];
    const pool = this.poolFor(url);
    const out = new Map<string, RpcLogRecord>();
    const deadline = this.deps.now() + (options.timeoutMs ?? this.config.timeoutMs * 4);
    const fetchRange = async (from: number, to: number, limit = Number.MAX_SAFE_INTEGER): Promise<void> => {
      const span = to - from + 1;
      const window = Math.max(this.config.logsMinRange, Math.min(this.logsWindow(pool), limit));
      if (span > window) {
        for (let start = from; start <= to; start += window) await fetchRange(start, Math.min(to, start + window - 1));
        return;
      }
      try {
        const logs = await this.call<RpcLogRecord[]>(url, "eth_getLogs", [{
          ...(filter.address !== undefined ? { address: filter.address } : {}),
          ...(filter.topics ? { topics: filter.topics } : {}),
          fromBlock: `0x${from.toString(16)}`,
          toBlock: `0x${to.toString(16)}`
        }], { timeoutMs: Math.max(1_000, deadline - this.deps.now()) });
        for (const log of logs || []) {
          if (log.removed) continue;
          out.set(`${log.blockHash || log.blockNumber}:${log.transactionHash}:${log.logIndex ?? log.topics.join(",")}`, log);
        }
      } catch (error) {
        if (!(error instanceof RpcError) || error.kind !== "range_limit" || span <= this.config.logsMinRange) throw error;
        // Halving guarantees progress even when no provider told us its limit (result-size caps, unknown wording).
        await fetchRange(from, to, Math.max(this.config.logsMinRange, Math.floor(span / 2)));
      }
    };
    await fetchRange(filter.fromBlock, filter.toBlock);
    return [...out.values()].sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber))
      || Number(BigInt(a.logIndex || "0x0") - BigInt(b.logIndex || "0x0")));
  }

  /**
   * Asks every usable member for its head directly (one request each, budget permitting). Keeps per-member heads
   * fresh so log queries avoid lagging nodes. Returns the highest head seen, or null when nobody answered.
   */
  async probeHeads(url: string, timeoutMs = 4_000): Promise<number | null> {
    const pool = this.poolFor(url);
    const results = await Promise.all(pool.members.map(async (member) => {
      if (member.wrongChain !== null || member.breaker.getState() === "open" || !member.breaker.tryAcquire()) return null;
      if (!member.bucket.tryTake()) {
        member.breaker.releaseProbe();
        return null;
      }
      try {
        const hex = await this.request<string>(member, "eth_blockNumber", [], timeoutMs);
        return typeof hex === "string" && /^0x[0-9a-f]+$/i.test(hex) ? Number(BigInt(hex)) : null;
      } catch (error) {
        this.recordFailure(member, error instanceof RpcError ? error : classifyRpcFailure({ method: "eth_blockNumber", message: (error as Error)?.message }));
        return null;
      }
    }));
    const heads = results.filter((value): value is number => value !== null);
    return heads.length > 0 ? Math.max(...heads) : null;
  }

  /**
   * Checks each member reports the expected chain id. A fallback URL pointed at the wrong network would otherwise
   * serve plausible-looking but wrong data. Mismatched members are excluded until the next successful check.
   */
  async verifyChainId(url: string, expectedChainId: number, timeoutMs = 5_000): Promise<{ ok: number; wrong: number; unknown: number }> {
    const pool = this.poolFor(url);
    const out = { ok: 0, wrong: 0, unknown: 0 };
    await Promise.all(pool.members.map(async (member) => {
      try {
        const hex = await this.request<string>(member, "eth_chainId", [], timeoutMs);
        const reported = typeof hex === "string" && /^0x[0-9a-f]+$/i.test(hex) ? Number(BigInt(hex)) : null;
        if (reported === null) {
          out.unknown += 1;
        } else if (reported === expectedChainId) {
          member.wrongChain = null;
          out.ok += 1;
        } else {
          member.wrongChain = reported;
          member.lastErrorKind = "deterministic";
          out.wrong += 1;
        }
      } catch {
        out.unknown += 1;
      }
    }));
    return out;
  }

  /** Health snapshot for the admin endpoint. Contains no URLs or keys. */
  status(): PoolStatus[] {
    const now = this.deps.now();
    return [...this.pools.values()].map((pool) => ({
      chain: pool.chain,
      members: pool.members.map((member, index): UpstreamStatus => ({
        label: `${member.provider}#${index + 1}`,
        provider: member.provider,
        state: member.breaker.getState(),
        parkedForMs: Math.max(0, member.breaker.waitMs()),
        inflight: member.inflight,
        tokens: member.bucket.available(),
        requests: member.requests,
        failures: member.failures,
        errorRate: Number(member.ewmaErrors.toFixed(3)),
        latencyMs: member.ewmaLatencyMs === null ? null : Math.round(member.ewmaLatencyMs),
        lastBlock: member.lastBlock,
        logsMaxRange: member.logsCap(now),
        lastErrorKind: member.lastErrorKind,
        wrongChainId: member.wrongChain
      }))
    }));
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private logsWindow(pool: Pool): number {
    const now = this.deps.now();
    let best = 0;
    for (const member of pool.members) {
      const cap = member.logsCap(now);
      best = Math.max(best, cap ?? this.config.logsInitialRange);
    }
    return Math.max(this.config.logsMinRange, best || this.config.logsInitialRange);
  }

  private upstreamFor(url: string): Upstream {
    const existing = this.upstreams.get(url);
    if (existing) return existing;
    const provider = providerOf(url);
    const rps = this.config.providerRps[provider] ?? this.config.defaultRps;
    // One bucket per URL: every chain that shares a key shares its budget.
    let bucket = this.buckets.get(url);
    if (!bucket) {
      bucket = new TokenBucket(rps, Math.max(1, rps * this.config.burstSeconds), this.deps.now);
      this.buckets.set(url, bucket);
    }
    const upstream = new Upstream(url, bucket, this.config, this.deps.now);
    this.upstreams.set(url, upstream);
    return upstream;
  }

  private poolFor(url: string): Pool {
    let pool = this.pools.get(url);
    if (!pool) {
      pool = { chain: "adhoc", members: [this.upstreamFor(url)] };
      this.pools.set(url, pool);
    }
    return pool;
  }

  private score(member: Upstream, headLag: number): number {
    const latency = (member.ewmaLatencyMs ?? 300) / 1000;
    return latency + member.ewmaErrors * 5 + headLag * 0.4 + member.inflight * 0.2;
  }

  private maxHead(pool: Pool): number {
    const now = this.deps.now();
    let head = 0;
    for (const member of pool.members) {
      if (member.lastBlock !== null && now - member.lastBlockAt < BLOCK_FRESH_MS) head = Math.max(head, member.lastBlock);
    }
    return head;
  }

  private span(method: string, params: unknown[]): number | undefined {
    if (method !== "eth_getLogs") return undefined;
    const filter = params[0] as { fromBlock?: unknown; toBlock?: unknown } | undefined;
    const from = typeof filter?.fromBlock === "string" && /^0x[0-9a-f]+$/i.test(filter.fromBlock) ? Number(BigInt(filter.fromBlock)) : undefined;
    const to = typeof filter?.toBlock === "string" && /^0x[0-9a-f]+$/i.test(filter.toBlock) ? Number(BigInt(filter.toBlock)) : undefined;
    return from !== undefined && to !== undefined ? to - from + 1 : undefined;
  }

  /** Chooses the best member that can take this request now, or says how long until one can. */
  private pick(pool: Pool, method: string, span: number | undefined, tries: Map<Upstream, number>, write: boolean, toBlock?: number):
    { member: Upstream } | { waitMs: number } | null {
    const now = this.deps.now();
    const head = this.maxHead(pool);
    let candidates = pool.members.filter((member) => {
      if (member.wrongChain !== null) return false;
      if (!member.supports(method, now)) return false;
      const used = tries.get(member) ?? 0;
      if (write ? used >= 1 : used >= 2) return false;
      const cap = member.logsCap(now);
      return !(span !== undefined && cap !== null && span > cap);
    });
    if (candidates.length === 0) return null;
    if (toBlock !== undefined) {
      // A node that has not reached toBlock can answer eth_getLogs with a silently short (empty) result, which would
      // let the indexer move its checkpoint past real events. Prefer members known to be at or past toBlock.
      const caughtUp = candidates.filter((member) => member.lastBlock !== null && now - member.lastBlockAt < BLOCK_FRESH_MS && member.lastBlock >= toBlock);
      const behind = (member: Upstream) => member.lastBlock !== null && now - member.lastBlockAt < BLOCK_FRESH_MS && member.lastBlock < toBlock;
      candidates = caughtUp.length > 0 ? caughtUp : candidates.filter((member) => !behind(member));
      if (candidates.length === 0) return null;
    }

    const ready = candidates
      .filter((member) => member.breaker.getState() !== "open" && member.bucket.available() >= 1)
      .sort((a, b) => this.score(a, this.lag(a, head)) - this.score(b, this.lag(b, head)));
    for (const member of ready) {
      if (!member.breaker.tryAcquire()) continue;
      if (member.bucket.tryTake()) return { member };
      member.breaker.releaseProbe();
    }
    const waitMs = Math.min(...candidates.map((member) => Math.max(member.breaker.waitMs(), member.bucket.waitMs())));
    return { waitMs: Math.max(1, Number.isFinite(waitMs) ? waitMs : this.config.maxQueueWaitMs + 1) };
  }

  private toBlock(method: string, params: unknown[]): number | undefined {
    if (method !== "eth_getLogs") return undefined;
    const value = (params[0] as { toBlock?: unknown } | undefined)?.toBlock;
    return typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) ? Number(BigInt(value)) : undefined;
  }

  private lag(member: Upstream, head: number): number {
    if (member.lastBlock === null || this.deps.now() - member.lastBlockAt >= BLOCK_FRESH_MS) return 0;
    return Math.max(0, head - member.lastBlock);
  }

  private async execute<T>(pool: Pool, method: string, params: unknown[], deadline: number, options: RpcCallOptions = {}): Promise<T | null> {
    const write = isWriteMethod(method);
    // A raw signed transaction, or a write the caller marked idempotent (a UserOperation: same hash on every bundler,
    // and the EntryPoint nonce stops it executing twice), may be handed to another member after an unclear failure.
    const idempotent = write && (method === "eth_sendRawTransaction" || options.idempotentResult !== undefined);
    const span = this.span(method, params);
    const toBlock = this.toBlock(method, params);
    const tries = new Map<Upstream, number>();
    let ambiguous = false;
    let last: RpcError | undefined;
    let attempts = 0;
    let waits = 0;

    while (attempts < this.config.maxAttempts) {
      const remaining = deadline - this.deps.now();
      if (remaining <= 0) break;
      const choice = this.pick(pool, method, span, tries, write, toBlock);
      if (choice === null) break;
      if ("waitMs" in choice) {
        // Everything is parked or out of budget. Queue briefly for a token; otherwise fail fast so callers do not pile up.
        if (choice.waitMs > this.config.maxQueueWaitMs || choice.waitMs >= remaining || (waits += 1) > 8) break;
        await this.deps.sleep(choice.waitMs);
        continue;
      }

      attempts += 1;
      const { member } = choice;
      tries.set(member, (tries.get(member) ?? 0) + 1);
      try {
        const result = await this.request<T>(member, method, params, Math.min(this.config.attemptTimeoutMs, remaining));
        return result;
      } catch (raw) {
        const error = raw instanceof RpcError ? raw : classifyRpcFailure({ method, message: (raw as Error)?.message });
        last = error;
        this.recordFailure(member, error);

        if (error.kind === "deterministic") {
          if (ambiguous && idempotent && ALREADY_KNOWN.test(error.message)) {
            // An earlier attempt reached a node and the payload is now known network-wide: that is success.
            if (options.idempotentResult !== undefined) return options.idempotentResult as T;
            if (typeof params[0] === "string") return keccak256(params[0]) as unknown as T;
          }
          if (ambiguous) throw new RpcError(error.message, error.kind, method, { ...error.details, ambiguous: true });
          throw error;
        }
        if (error.kind === "range_limit") {
          // Not a fault: this member just cannot serve that window. Try one that can, otherwise let the caller split.
          const cap = error.details.maxRange ?? (span && span > 1 ? Math.floor(span / 2) : undefined);
          if (cap) {
            member.logsMaxRange = cap;
            member.logsLearnedAt = this.deps.now();
          }
          continue;
        }
        if (write && (error.kind === "timeout" || error.kind === "network" || error.kind === "server")) {
          ambiguous = true;
          // Only an idempotent write is safe to hand to another node; anything else surfaces as ambiguous.
          if (!idempotent) throw new RpcError(error.message, error.kind, method, { ...error.details, ambiguous: true });
        }
        const others = pool.members.some((m) => m !== member && m.supports(method, this.deps.now()) && (tries.get(m) ?? 0) < 2);
        if (!others && attempts < this.config.maxAttempts && !write) {
          const backoff = Math.min(200 * 2 ** (attempts - 1), 2_000) * (0.5 + this.deps.random() / 2);
          if (backoff >= deadline - this.deps.now()) break;
          await this.deps.sleep(backoff);
        }
      }
    }

    if (!last && toBlock !== undefined && pool.members.some((m) => m.lastBlock !== null && m.lastBlock < toBlock)) {
      throw new RpcError(`${method}: no upstream has reached block ${toBlock} yet`, "unavailable", method);
    }
    if (last?.kind === "range_limit") {
      const caps = pool.members.map((m) => m.logsCap(this.deps.now())).filter((c): c is number => c !== null);
      throw new RpcError(last.message, "range_limit", method, { ...last.details, maxRange: last.details.maxRange ?? (caps.length ? Math.max(...caps) : undefined) });
    }
    if (last) {
      throw ambiguous ? new RpcError(last.message, last.kind, method, { ...last.details, ambiguous: true }) : last;
    }
    throw new RpcError(`${method}: no upstream available`, "unavailable", method);
  }

  private recordFailure(member: Upstream, error: RpcError): void {
    member.lastErrorKind = error.kind;
    switch (error.kind) {
      case "deterministic":
      case "range_limit":
        // The node answered correctly; the request was the problem.
        member.breaker.recordSuccess();
        return;
      case "rate_limited": {
        const ms = error.details.retryAfterMs ?? 1_000;
        member.bucket.penalize(ms);
        member.breaker.releaseProbe();
        member.failures += 1;
        return;
      }
      case "quota":
        member.failures += 1;
        member.breaker.park(this.config.quotaCooldownMs);
        return;
      case "auth":
        member.failures += 1;
        member.breaker.park(this.config.breakerMaxCooldownMs);
        return;
      case "unsupported":
        member.unsupported.set(error.method, this.deps.now() + UNSUPPORTED_TTL_MS);
        member.breaker.releaseProbe();
        return;
      default:
        member.failures += 1;
        member.breaker.recordFailure();
    }
  }

  private async request<T>(member: Upstream, method: string, params: unknown[], timeoutMs: number): Promise<T | null> {
    const started = this.deps.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    member.inflight += 1;
    member.requests += 1;
    try {
      let response;
      try {
        response = await this.deps.fetch(member.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: controller.signal
        });
      } catch (error) {
        const name = (error as Error)?.name;
        throw classifyRpcFailure({
          method,
          aborted: controller.signal.aborted || name === "AbortError" || name === "TimeoutError",
          networkFailure: true,
          message: `${method} request failed`
        });
      }

      const text = await response.text().catch(() => "");
      let payload: { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | undefined;
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = undefined;
      }

      if (!response.ok) {
        const detail = payload?.error?.message;
        throw classifyRpcFailure({
          method,
          status: response.status,
          code: payload?.error?.code,
          message: detail ? `${method}: ${detail}` : `${method} HTTP ${response.status}`,
          retryAfterHeader: response.headers.get("retry-after")
        });
      }
      if (!payload || typeof payload !== "object") {
        throw classifyRpcFailure({ method, status: 502, message: `${method} returned a malformed response` });
      }
      if (payload.error) {
        throw classifyRpcFailure({
          method,
          code: payload.error.code,
          data: payload.error.data,
          message: payload.error.message || `${method} RPC error`,
          retryAfterHeader: response.headers.get("retry-after")
        });
      }
      if (!("result" in payload)) {
        throw classifyRpcFailure({ method, status: 502, message: `${method} returned neither result nor error` });
      }

      const elapsed = this.deps.now() - started;
      member.ewmaLatencyMs = member.ewmaLatencyMs === null ? elapsed : member.ewmaLatencyMs * 0.8 + elapsed * 0.2;
      member.ewmaErrors *= 0.9;
      member.breaker.recordSuccess();
      if (method === "eth_blockNumber" && typeof payload.result === "string" && /^0x[0-9a-f]+$/i.test(payload.result)) {
        member.lastBlock = Number(BigInt(payload.result));
        member.lastBlockAt = this.deps.now();
      }
      return (payload.result ?? null) as T | null;
    } catch (error) {
      const rpcError = error instanceof RpcError ? error : classifyRpcFailure({ method, message: (error as Error)?.message });
      if (rpcError.kind !== "deterministic" && rpcError.kind !== "range_limit") {
        member.ewmaErrors = member.ewmaErrors * 0.9 + 0.1;
      }
      throw rpcError;
    } finally {
      clearTimeout(timer);
      member.inflight -= 1;
    }
  }

  /** Kill-switch path (RPC_GATEWAY_ENABLED=false): one plain request, same error shape, no retries. */
  private async passthrough<T>(url: string, method: string, params: unknown[], deadline: number): Promise<T | null> {
    const member = this.upstreamFor(url);
    return this.request<T>(member, method, params, Math.max(1, deadline - this.deps.now()));
  }
}


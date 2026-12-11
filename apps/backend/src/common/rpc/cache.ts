import type { Clock } from "./types";

interface Entry {
  value: unknown;
  expiresAt: number;
}

/** Block-number tags that change under you. Anything using them is never cached beyond a very short TTL. */
const MOVING_TAGS = new Set(["latest", "pending", "safe", "finalized", "earliest"]);

export interface CachePolicy {
  ttlMs: number;
  /** Whether a `null` result may be cached (receipts and logs for unconfirmed things must not be). */
  cacheNull: boolean;
}

/**
 * Decides whether and how long a response may be reused. Deliberately conservative: eth_call and anything
 * about pending state are never cached, because a stale read there can approve or block real money.
 */
export function cachePolicy(method: string, params: unknown[]): CachePolicy | null {
  switch (method) {
    case "eth_chainId":
    case "net_version":
      return { ttlMs: 24 * 60 * 60_000, cacheNull: false };
    case "eth_blockNumber":
      return { ttlMs: 800, cacheNull: false };
    case "eth_getTransactionReceipt":
      // A receipt can still change in a reorg, so keep this short. Null (not mined yet) is never cached.
      return { ttlMs: 10_000, cacheNull: false };
    case "eth_getLogs": {
      const filter = params[0] as { fromBlock?: unknown; toBlock?: unknown; blockHash?: unknown } | undefined;
      if (!filter) return null;
      if (typeof filter.blockHash === "string") return { ttlMs: 60_000, cacheNull: true };
      const concrete = (v: unknown) => typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) && !MOVING_TAGS.has(v);
      // Only an explicit, closed range. The indexer additionally keeps the head out of its windows.
      return concrete(filter.fromBlock) && concrete(filter.toBlock) ? { ttlMs: 20_000, cacheNull: true } : null;
    }
    default:
      return null;
  }
}

export class ResponseCache {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly maxEntries: number, private readonly now: Clock) {}

  get(key: string): { hit: true; value: unknown } | { hit: false } {
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return { hit: false };
    }
    // Refresh insertion order so eviction below drops the least recently used entry.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hit: true, value: entry.value };
  }

  set(key: string, value: unknown, ttlMs: number): void {
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  size(): number {
    return this.entries.size;
  }
}

/**
 * Small in-memory read cache with single-flight: concurrent callers of the same key share one load, and a result is
 * reused for `ttlMs`. `ttlMs = 0` means "share a load that is already running, never reuse a finished one" (used for
 * values that must be fresh, like a nonce). Failures are never cached.
 */
export class TtlCache {
  private readonly entries = new Map<string, { value: unknown; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly maxEntries = 2_000, private readonly now: () => number = Date.now) {}

  async get<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > this.now()) return hit.value as T;
    const running = this.inflight.get(key);
    if (running) return running as Promise<T>;

    const promise: Promise<T> = loader()
      .then((value) => {
        if (ttlMs > 0) this.store(key, value, ttlMs);
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  /** Drops cached values whose key starts with the prefix. */
  invalidate(prefix: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.entries.delete(key);
  }

  private store(key: string, value: unknown, ttlMs: number): void {
    if (this.entries.size >= this.maxEntries) {
      const at = this.now();
      for (const [k, v] of this.entries) if (v.expiresAt <= at) this.entries.delete(k);
      // Still full: drop the oldest insertions.
      while (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }
}

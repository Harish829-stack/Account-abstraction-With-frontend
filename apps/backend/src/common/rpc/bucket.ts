import type { Clock } from "./types";

/**
 * Token bucket for one provider key. The same key is shared by every chain that uses it, so the budget
 * models what the provider actually enforces rather than what each caller wants.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private blockedUntil = 0;

  constructor(private readonly ratePerSecond: number, private readonly burst: number, private readonly now: Clock) {
    this.tokens = burst;
    this.last = now();
  }

  private refill(): void {
    const t = this.now();
    const elapsed = Math.max(0, t - this.last) / 1000;
    this.last = t;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSecond);
  }

  tryTake(cost = 1): boolean {
    this.refill();
    if (this.now() < this.blockedUntil) return false;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }

  /** Milliseconds until `cost` tokens are available. */
  waitMs(cost = 1): number {
    this.refill();
    const blocked = Math.max(0, this.blockedUntil - this.now());
    const missing = Math.max(0, cost - this.tokens);
    const refillMs = this.ratePerSecond > 0 ? Math.ceil((missing / this.ratePerSecond) * 1000) : Number.MAX_SAFE_INTEGER;
    return Math.max(blocked, refillMs);
  }

  /** The provider said "slow down". Drain the bucket and stop issuing tokens for a while. */
  penalize(ms: number): void {
    this.tokens = 0;
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
  }

  available(): number {
    this.refill();
    if (this.now() < this.blockedUntil) return 0;
    return Math.floor(this.tokens);
  }
}

import type { Clock } from "./types";

export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
  maxCooldownMs: number;
}

/**
 * Per-upstream circuit breaker. Consecutive failures open it; after a cooldown exactly one probe is let
 * through (half-open). A probe success closes it, a probe failure reopens it with a longer cooldown.
 */
export class CircuitBreaker {
  private state: BreakerState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private cooldownMs: number;
  private probeInFlight = false;
  private parkedUntil = 0;

  constructor(private readonly options: BreakerOptions, private readonly now: Clock) {
    this.cooldownMs = options.cooldownMs;
  }

  /** Current state, advancing open -> half_open once the cooldown has passed. */
  getState(): BreakerState {
    if (this.state === "open" && this.now() >= this.openedAt + this.cooldownMs && this.now() >= this.parkedUntil) {
      this.state = "half_open";
      this.probeInFlight = false;
    }
    return this.state;
  }

  /** Whether a request may go to this upstream right now. A half-open breaker admits one probe at a time. */
  tryAcquire(): boolean {
    const state = this.getState();
    if (state === "closed") return true;
    if (state === "open") return false;
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  /** Milliseconds until this upstream may be tried again (0 when usable). */
  waitMs(): number {
    const state = this.getState();
    if (state !== "open") return 0;
    return Math.max(this.openedAt + this.cooldownMs, this.parkedUntil) - this.now();
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    if (this.state !== "closed") {
      this.state = "closed";
      this.cooldownMs = this.options.cooldownMs;
    }
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.state === "half_open") {
      this.cooldownMs = Math.min(this.cooldownMs * 2, this.options.maxCooldownMs);
      this.open();
      return;
    }
    if (this.state === "closed" && this.consecutiveFailures >= this.options.failureThreshold) this.open();
  }

  /** Release a half-open probe slot without judging the upstream, e.g. the failure was our own bug. */
  releaseProbe(): void {
    this.probeInFlight = false;
  }

  /** Park the upstream for a known period (Retry-After, daily quota, bad key). */
  park(ms: number): void {
    this.parkedUntil = Math.max(this.parkedUntil, this.now() + ms);
    this.cooldownMs = Math.max(this.cooldownMs, Math.min(ms, this.options.maxCooldownMs));
    this.open();
  }

  private open(): void {
    this.state = "open";
    this.openedAt = this.now();
    this.probeInFlight = false;
  }
}

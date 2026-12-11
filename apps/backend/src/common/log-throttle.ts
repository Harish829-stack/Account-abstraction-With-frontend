/**
 * Keeps repeated failures readable. A dependency that is down makes every worker fail on every tick; one line per
 * key every `everyMs`, with a count of what was skipped, tells the operator the same thing without burying the log.
 */
export class LogThrottle {
  private readonly state = new Map<string, { at: number; suppressed: number }>();

  constructor(private readonly everyMs = 30_000, private readonly maxKeys = 500) {}

  /** `log` is true when this event should be written now; `suppressed` is how many were skipped since the last one. */
  check(key: string, now = Date.now()): { log: boolean; suppressed: number } {
    const entry = this.state.get(key);
    if (!entry || now - entry.at >= this.everyMs) {
      if (!entry && this.state.size >= this.maxKeys) this.state.delete(this.state.keys().next().value as string);
      this.state.set(key, { at: now, suppressed: 0 });
      return { log: true, suppressed: entry?.suppressed ?? 0 };
    }
    entry.suppressed += 1;
    return { log: false, suppressed: entry.suppressed };
  }

  /** Call when the dependency is healthy again so the next failure is logged at once. */
  reset(key: string): void {
    this.state.delete(key);
  }
}

/** Writes `message` through `write` at most once per window for `key`, adding how many repeats were skipped. */
export function throttled(throttle: LogThrottle, key: string, message: string, write: (line: string) => void): void {
  const { log, suppressed } = throttle.check(key);
  if (!log) return;
  write(suppressed > 0 ? `${message} (${suppressed} similar suppressed)` : message);
}

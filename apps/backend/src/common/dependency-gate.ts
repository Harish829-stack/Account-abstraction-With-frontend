/**
 * Shared dependency gate (circuit breaker) for background workers.
 *
 * When Postgres or Redis is down, every worker (webhook processor, receipts, indexer, heartbeat, reconcilers) used
 * to keep ticking, fail, log and retry on its own timer. The gate gives them one shared answer to "is it worth
 * trying right now?": after repeated dependency failures it closes with exponential back-off, lets exactly one
 * probe call through when the back-off elapses (half-open), and reopens on the first success.
 *
 * Workers wrap a tick as `gate.guard("db", () => work())`. Only infrastructure errors trip the gate (see
 * {@link isInfraError}); a bad request or a logic bug must not stop every worker.
 */
export type Dependency = "db" | "redis";

interface DepState {
  failures: number;
  /** Earliest time the next call (the probe) may run while the gate is closed. */
  nextAttemptAt: number;
  probing: boolean;
  lastError?: string;
}

export interface GateOptions {
  baseMs: number;
  maxMs: number;
  /** Failures before the gate closes; tolerates a single transient blip. */
  threshold: number;
  now: () => number;
}

const positive = (value: string | undefined, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback);

const PRISMA_INFRA_CODES = new Set(["P1000", "P1001", "P1002", "P1008", "P1017", "P2024", "P2037"]);
const NETWORK_PATTERN = /(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|connection (?:terminated|closed|refused)|can't reach database|server has closed the connection|too many connections|Connection is closed|Stream isn't writeable|max retries per request)/i;

/** True for "the dependency is unreachable" errors; false for anything caused by the request or by our own bug. */
export function isInfraError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; name?: string; message?: string };
  if (typeof e.code === "string" && PRISMA_INFRA_CODES.has(e.code)) return true;
  if (e.name === "PrismaClientInitializationError") return true;
  return NETWORK_PATTERN.test(String(e.message ?? "")) || (typeof e.code === "string" && NETWORK_PATTERN.test(e.code));
}

export class DependencyGate {
  private readonly state = new Map<Dependency, DepState>();
  private readonly options: GateOptions;
  private readonly listeners: Array<(dep: Dependency, up: boolean) => void> = [];

  constructor(options: Partial<GateOptions> = {}) {
    this.options = {
      baseMs: positive(process.env.DEP_GATE_BASE_MS, 2_000),
      maxMs: positive(process.env.DEP_GATE_MAX_MS, 60_000),
      threshold: positive(process.env.DEP_GATE_THRESHOLD, 2),
      now: () => Date.now(),
      ...options
    };
  }

  private get(dep: Dependency): DepState {
    let state = this.state.get(dep);
    if (!state) {
      state = { failures: 0, nextAttemptAt: 0, probing: false };
      this.state.set(dep, state);
    }
    return state;
  }

  /** True when a call may run now: gate open, or closed but the back-off elapsed and no probe is in flight. */
  allow(...deps: Dependency[]): boolean {
    const now = this.options.now();
    const required: Dependency[] = deps.length > 0 ? deps : ["db"];
    // Evaluate all first so a probe slot is only taken when every dependency agrees.
    for (const dep of required) {
      const state = this.get(dep);
      if (state.failures >= this.options.threshold && (state.probing || now < state.nextAttemptAt)) return false;
    }
    for (const dep of required) {
      const state = this.get(dep);
      if (state.failures >= this.options.threshold) state.probing = true;
    }
    return true;
  }

  isUp(dep: Dependency): boolean {
    return this.get(dep).failures < this.options.threshold;
  }

  success(...deps: Dependency[]): void {
    for (const dep of deps.length > 0 ? deps : (["db"] as Dependency[])) {
      const state = this.get(dep);
      const wasDown = state.failures >= this.options.threshold;
      state.failures = 0;
      state.nextAttemptAt = 0;
      state.probing = false;
      state.lastError = undefined;
      if (wasDown) this.listeners.forEach((listener) => listener(dep, true));
    }
  }

  failure(dep: Dependency, error: unknown): void {
    const state = this.get(dep);
    const wasUp = state.failures < this.options.threshold;
    state.failures += 1;
    state.probing = false;
    state.lastError = (error as Error)?.message?.slice(0, 200);
    const exponent = Math.max(0, state.failures - this.options.threshold);
    state.nextAttemptAt = this.options.now() + Math.min(this.options.maxMs, this.options.baseMs * 2 ** exponent);
    if (wasUp && state.failures >= this.options.threshold) this.listeners.forEach((listener) => listener(dep, false));
  }

  /** Called on every up/down transition, e.g. to trigger a reconcile when a dependency returns. */
  onChange(listener: (dep: Dependency, up: boolean) => void): void {
    this.listeners.push(listener);
  }

  /**
   * Runs `fn` if the gate allows it. Infra errors trip the gate and resolve to `undefined`; other errors are
   * rethrown to the caller untouched. A skipped call also resolves to `undefined`.
   */
  async guard<T>(dep: Dependency | Dependency[], fn: () => Promise<T>): Promise<T | undefined> {
    const deps = Array.isArray(dep) ? dep : [dep];
    if (!this.allow(...deps)) return undefined;
    try {
      const result = await fn();
      this.success(...deps);
      return result;
    } catch (error) {
      if (!isInfraError(error)) {
        // The dependency answered (with an application error): release a probe slot without closing the gate.
        for (const d of deps) this.get(d).probing = false;
        throw error;
      }
      const culprit: Dependency = deps.length === 1 ? deps[0] : /redis/i.test(String((error as Error).message)) ? "redis" : deps[0];
      this.failure(culprit, error);
      for (const d of deps) if (d !== culprit) this.get(d).probing = false;
      return undefined;
    }
  }

  snapshot(): Record<Dependency, { up: boolean; failures: number; retryInMs: number; lastError?: string }> {
    const now = this.options.now();
    const out = {} as Record<Dependency, { up: boolean; failures: number; retryInMs: number; lastError?: string }>;
    for (const dep of ["db", "redis"] as Dependency[]) {
      const state = this.get(dep);
      out[dep] = { up: state.failures < this.options.threshold, failures: state.failures, retryInMs: Math.max(0, state.nextAttemptAt - now), lastError: state.lastError };
    }
    return out;
  }
}

let shared: DependencyGate | undefined;

/** Process-wide gate so every worker backs off together. */
export function getDependencyGate(): DependencyGate {
  shared ??= new DependencyGate();
  return shared;
}

/** Test helper. */
export function setDependencyGateForTests(gate: DependencyGate | undefined): void {
  shared = gate;
}

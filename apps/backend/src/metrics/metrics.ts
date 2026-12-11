import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "@prometheus-io/client";
import { getDependencyGate } from "../common/dependency-gate";
import { processRole } from "../common/process-role";

/**
 * Process-wide Prometheus registry. Module-level so plain functions (the HTTP middleware, the rate limiter) can
 * record without Nest injection. Labels are bounded on purpose: route templates, never raw paths, and no addresses,
 * user ids or hashes.
 */
export const registry = new Registry();

export const httpDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration by method, route template and status class",
  labelNames: ["method", "route", "status_class"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry]
});

export const httpRateLimited = new Counter({
  name: "http_rate_limited_total",
  help: "Requests rejected with 429 by the HTTP rate limiter",
  registers: [registry]
});

new Gauge({
  name: "dependency_up",
  help: "1 when the shared dependency gate considers the dependency reachable, 0 when it is backing off",
  labelNames: ["dependency"] as const,
  registers: [registry],
  collect() {
    for (const [dependency, state] of Object.entries(getDependencyGate().snapshot())) this.set({ dependency }, state.up ? 1 : 0);
  }
});

new Gauge({
  name: "dependency_consecutive_failures",
  help: "Consecutive failed calls to the dependency since the last success",
  labelNames: ["dependency"] as const,
  registers: [registry],
  collect() {
    for (const [dependency, state] of Object.entries(getDependencyGate().snapshot())) this.set({ dependency }, state.failures);
  }
});

new Gauge({
  name: "process_role_info",
  help: "Which role this process runs (all, api or worker); the value is always 1",
  labelNames: ["role"] as const,
  registers: [registry],
  collect() {
    this.set({ role: processRole() }, 1);
  }
});

let defaultsStarted = false;
/** Node.js runtime metrics (event loop lag, heap, GC, handles). Started once, from the Nest lifecycle. */
export function startDefaultMetrics(): void {
  if (defaultsStarted) return;
  defaultsStarted = true;
  collectDefaultMetrics({ register: registry });
}

/** Records one finished HTTP request. `route` is the Express route template ("/accounts/:address"), if any. */
export function observeHttp(method: string, route: string | undefined, statusCode: number, seconds: number): void {
  httpDuration.observe(
    { method, route: route && route.length <= 120 ? route : "unmatched", status_class: `${Math.floor(statusCode / 100)}xx` },
    seconds
  );
}

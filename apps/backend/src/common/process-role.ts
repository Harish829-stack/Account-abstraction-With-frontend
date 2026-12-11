/**
 * Which part of the system this process runs.
 *
 *   PROCESS_ROLE=all     (default) HTTP API and background workers in one process: today's single-service deploy.
 *   PROCESS_ROLE=api     HTTP API only. No polling loops, indexer, webhook processor or event consumers; scale out freely.
 *   PROCESS_ROLE=worker  Background workers (they coordinate through Redis leases, so several replicas are safe).
 *                        The HTTP server still starts (health, metrics) but should not be routed to by the public proxy.
 *
 * Unset or unrecognised values mean "all", so existing deployments behave exactly as before.
 */
export type ProcessRole = "all" | "api" | "worker";

export function processRole(env: Record<string, string | undefined> = process.env): ProcessRole {
  const raw = env.PROCESS_ROLE?.trim().toLowerCase();
  return raw === "api" || raw === "worker" ? raw : "all";
}

/** True when this process should run polling loops and event consumers. */
export function runsBackgroundWork(env: Record<string, string | undefined> = process.env): boolean {
  return processRole(env) !== "api";
}

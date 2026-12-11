import type { RpcGatewayConfig } from "./types";

type Env = Record<string, string | undefined>;

function positive(env: Env, name: string, fallback: number): number {
  const parsed = Number(env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Providers differ a lot in what they allow per second. Conservative defaults; override with RPC_PROVIDER_RPS. */
const DEFAULT_PROVIDER_RPS: Record<string, number> = {
  alchemy: 25,
  infura: 10,
  quicknode: 15,
  ankr: 8,
  drpc: 8,
  publicnode: 4
};

export function parseProviderRps(raw: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (raw || "").split(",")) {
    const [name, value] = part.split("=").map((item) => item.trim());
    const rps = Number(value);
    if (name && Number.isFinite(rps) && rps > 0) out[name.toLowerCase()] = rps;
  }
  return out;
}

export function loadRpcGatewayConfig(env: Env = process.env): RpcGatewayConfig {
  return {
    enabled: env.RPC_GATEWAY_ENABLED !== "false",
    timeoutMs: positive(env, "RPC_TIMEOUT_MS", 12_000),
    attemptTimeoutMs: positive(env, "RPC_ATTEMPT_TIMEOUT_MS", 8_000),
    maxAttempts: Math.floor(positive(env, "RPC_MAX_ATTEMPTS", 4)),
    defaultRps: positive(env, "RPC_DEFAULT_RPS", 10),
    burstSeconds: positive(env, "RPC_BURST_SECONDS", 2),
    providerRps: { ...DEFAULT_PROVIDER_RPS, ...parseProviderRps(env.RPC_PROVIDER_RPS) },
    maxQueueWaitMs: positive(env, "RPC_MAX_QUEUE_WAIT_MS", 2_500),
    breakerFailureThreshold: Math.floor(positive(env, "RPC_BREAKER_FAILURES", 4)),
    breakerCooldownMs: positive(env, "RPC_BREAKER_COOLDOWN_MS", 10_000),
    breakerMaxCooldownMs: positive(env, "RPC_BREAKER_MAX_COOLDOWN_MS", 300_000),
    quotaCooldownMs: positive(env, "RPC_QUOTA_COOLDOWN_MS", 300_000),
    logsInitialRange: Math.floor(positive(env, "RPC_LOGS_INITIAL_RANGE", 500)),
    logsMinRange: 1,
    cacheMaxEntries: Math.floor(positive(env, "RPC_CACHE_MAX_ENTRIES", 2_000))
  };
}

export function providerOf(url: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "custom";
  }
  if (host.endsWith("alchemy.com")) return "alchemy";
  if (host.endsWith("infura.io")) return "infura";
  if (host.endsWith("quiknode.pro") || host.endsWith("quicknode.com")) return "quicknode";
  if (host.endsWith("ankr.com")) return "ankr";
  if (host.endsWith("drpc.org")) return "drpc";
  if (host.endsWith("publicnode.com")) return "publicnode";
  return "custom";
}

/** Splits a comma/space separated URL list from env, dropping blanks and anything that is not http(s). */
export function parseUrlList(raw: string | undefined): string[] {
  return (raw || "")
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => /^https?:\/\//i.test(item));
}

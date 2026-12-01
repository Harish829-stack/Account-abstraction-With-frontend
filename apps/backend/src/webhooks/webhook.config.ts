type Env = Record<string, string | undefined>;

export interface WebhookConfig {
  enabled: boolean;
  /** Signing keys by Alchemy webhook id. A body is accepted if it verifies under any one of them. */
  signingKeys: Record<string, string>;
  /** Alchemy webhook id for each chain id (used to register account addresses). */
  webhookIds: Record<number, string>;
  /** Alchemy dashboard auth token, only used to add/remove watched addresses. */
  authToken: string | undefined;
  maxBodyBytes: number;
  pollIntervalMs: number;
  reconcileIntervalMs: number;
  maxAttempts: number;
  retentionDays: number;
  batchSize: number;
  leaseMs: number;
  /** A confirmed hint is only worth a targeted scan this many blocks around the reported block. */
  hintPaddingBlocks: number;
}

function positive(env: Env, name: string, fallback: number): number {
  const parsed = Number(env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseJsonMap(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string" && v.length > 0)) as Record<string, string>;
  } catch {
    return {};
  }
}

export function loadWebhookConfig(env: Env = process.env): WebhookConfig {
  const signingKeys = parseJsonMap(env.ALCHEMY_WEBHOOK_SIGNING_KEYS);
  const webhookIds: Record<number, string> = {};
  for (const [chainId, id] of Object.entries(parseJsonMap(env.ALCHEMY_WEBHOOK_IDS))) {
    const parsed = Number(chainId);
    if (Number.isSafeInteger(parsed) && parsed > 0) webhookIds[parsed] = id;
  }
  return {
    // Off unless explicitly enabled AND at least one signing key exists: an unsigned receiver would be an open door.
    enabled: env.ALCHEMY_WEBHOOK_ENABLED === "true" && Object.keys(signingKeys).length > 0,
    signingKeys,
    webhookIds,
    authToken: env.ALCHEMY_AUTH_TOKEN || undefined,
    maxBodyBytes: positive(env, "ALCHEMY_WEBHOOK_MAX_BODY_BYTES", 1_000_000),
    pollIntervalMs: positive(env, "WEBHOOK_WORKER_INTERVAL_MS", 2_000),
    reconcileIntervalMs: positive(env, "ALCHEMY_WEBHOOK_RECONCILE_INTERVAL_MS", 60_000),
    maxAttempts: Math.floor(positive(env, "WEBHOOK_MAX_ATTEMPTS", 8)),
    retentionDays: positive(env, "WEBHOOK_RETENTION_DAYS", 7),
    batchSize: Math.floor(positive(env, "WEBHOOK_WORKER_BATCH", 20)),
    leaseMs: positive(env, "WEBHOOK_LEASE_MS", 60_000),
    hintPaddingBlocks: Math.floor(positive(env, "WEBHOOK_HINT_PADDING_BLOCKS", 2))
  };
}

export function isWebhookIngestEnabled(env: Env = process.env): boolean {
  return loadWebhookConfig(env).enabled;
}

/** Alchemy network names for chains we support. Only trusted for chains that also exist in our database. */
export const ALCHEMY_NETWORK_CHAIN_IDS: Record<string, number> = {
  ETH_MAINNET: 1,
  ETH_SEPOLIA: 11155111,
  BASE_MAINNET: 8453,
  BASE_SEPOLIA: 84532,
  ARB_MAINNET: 42161,
  ARB_SEPOLIA: 421614,
  OPT_MAINNET: 10,
  OPT_SEPOLIA: 11155420,
  MATIC_MAINNET: 137,
  MATIC_AMOY: 80002
};

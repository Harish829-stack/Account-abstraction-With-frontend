type Env = Record<string, string | undefined>;

export interface WebhookConfig {
  /** Master switch result: flag on AND something to authenticate deliveries with (static keys or managed webhooks). */
  enabled: boolean;
  /** Signing keys of webhooks created by hand, by Alchemy webhook id (optional; managed webhooks keep theirs in the database). */
  signingKeys: Record<string, string>;
  /** Chain id for each hand-made address-activity webhook (only used to map a delivery to a chain). */
  webhookIds: Record<number, string>;
  /** Alchemy dashboard auth token (Notify API): lets the backend create, move and extend webhooks. */
  authToken: string | undefined;
  /** Public HTTPS base URL Alchemy delivers to (no trailing slash). The webhook path is appended to it. */
  publicUrl: string | undefined;
  /** 32-byte key that encrypts signing keys at rest. */
  encryptionKey: Buffer | undefined;
  /** Prefix for webhook and variable names, so two deployments sharing one Alchemy account never collide. */
  namespace: string;
  /**
   * Managed mode: the backend creates and maintains the Alchemy webhooks itself. Needs the auth token, a public HTTPS
   * URL and the encryption key; without any one of them it stays off (hand-made webhooks still work for receiving).
   */
  manage: boolean;
  /** Why managed mode is off although it was asked for (undefined when on or not requested). */
  manageProblem: string | undefined;
  maxBodyBytes: number;
  pollIntervalMs: number;
  reconcileIntervalMs: number;
  maxAttempts: number;
  retentionDays: number;
  batchSize: number;
  leaseMs: number;
  /** A confirmed hint is only worth a targeted scan this many blocks around the reported block. */
  hintPaddingBlocks: number;
  /** Deliveries older than this are acknowledged and ignored (replay protection; the poller covers the blocks). */
  replayWindowMs: number;
  /** Addresses one provider webhook (or variable) holds before a second one is created. */
  maxShardAddresses: number;
  /** After a webhook event, refresh the touched accounts' balances and session state. */
  syncOnEvent: boolean;
  /** Most accounts refreshed per event. */
  maxSyncAccountsPerEvent: number;
  probeIntervalMs: number;
  heartbeatIntervalMs: number;
  /** A heartbeat gap longer than this at startup means deliveries may have been lost. */
  downAfterMs: number;
  /** Full refresh of every account after downtime or after the public URL came back (bounded, paced). */
  fullReconcileMaxAccounts: number;
  fullReconcilePerSecond: number;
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

/** Accepts 64 hex characters or base64 of exactly 32 bytes. */
export function parseEncryptionKey(raw: string | undefined): Buffer | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/]{43}=$/.test(value) || /^[A-Za-z0-9_-]{43}=?$/.test(value)) {
    const buffer = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (buffer.length === 32) return buffer;
  }
  return undefined;
}

/** HTTPS only, no credentials, query or fragment; trailing slashes removed. Returns undefined when unusable. */
export function normalizePublicUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

function cleanNamespace(raw: string | undefined): string {
  const value = (raw ?? "").trim().replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
  return value || "aaw";
}

export function loadWebhookConfig(env: Env = process.env): WebhookConfig {
  const signingKeys = parseJsonMap(env.ALCHEMY_WEBHOOK_SIGNING_KEYS);
  const webhookIds: Record<number, string> = {};
  for (const [chainId, id] of Object.entries(parseJsonMap(env.ALCHEMY_WEBHOOK_IDS))) {
    const parsed = Number(chainId);
    if (Number.isSafeInteger(parsed) && parsed > 0) webhookIds[parsed] = id;
  }
  const authToken = env.ALCHEMY_AUTH_TOKEN?.trim() || undefined;
  const publicUrl = normalizePublicUrl(env.WEBHOOK_PUBLIC_URL);
  const encryptionKey = parseEncryptionKey(env.WEBHOOK_KEY_ENCRYPTION_KEY);
  const flagOn = env.ALCHEMY_WEBHOOK_ENABLED === "true";
  const manageWanted = flagOn && env.ALCHEMY_WEBHOOK_MANAGE !== "false" && Boolean(authToken || env.WEBHOOK_PUBLIC_URL || env.WEBHOOK_KEY_ENCRYPTION_KEY);

  let manageProblem: string | undefined;
  if (manageWanted) {
    if (!authToken) manageProblem = "ALCHEMY_AUTH_TOKEN is not set";
    else if (!env.WEBHOOK_PUBLIC_URL?.trim()) manageProblem = "WEBHOOK_PUBLIC_URL is not set";
    else if (!publicUrl) manageProblem = "WEBHOOK_PUBLIC_URL must be an https:// URL without credentials, query or fragment";
    else if (!env.WEBHOOK_KEY_ENCRYPTION_KEY?.trim()) manageProblem = "WEBHOOK_KEY_ENCRYPTION_KEY is not set";
    else if (!encryptionKey) manageProblem = "WEBHOOK_KEY_ENCRYPTION_KEY must be 64 hex characters (32 bytes)";
  }
  const manage = manageWanted && manageProblem === undefined;

  return {
    // Off unless explicitly enabled AND there is a way to authenticate deliveries: an unsigned receiver would be an open door.
    enabled: flagOn && (manage || Object.keys(signingKeys).length > 0),
    signingKeys,
    webhookIds,
    authToken,
    publicUrl,
    encryptionKey,
    namespace: cleanNamespace(env.ALCHEMY_WEBHOOK_NAMESPACE),
    manage,
    manageProblem,
    maxBodyBytes: positive(env, "ALCHEMY_WEBHOOK_MAX_BODY_BYTES", 1_000_000),
    pollIntervalMs: positive(env, "WEBHOOK_WORKER_INTERVAL_MS", 2_000),
    reconcileIntervalMs: positive(env, "ALCHEMY_WEBHOOK_RECONCILE_INTERVAL_MS", 30_000),
    maxAttempts: Math.floor(positive(env, "WEBHOOK_MAX_ATTEMPTS", 8)),
    retentionDays: positive(env, "WEBHOOK_RETENTION_DAYS", 7),
    batchSize: Math.floor(positive(env, "WEBHOOK_WORKER_BATCH", 20)),
    leaseMs: positive(env, "WEBHOOK_LEASE_MS", 60_000),
    hintPaddingBlocks: Math.floor(positive(env, "WEBHOOK_HINT_PADDING_BLOCKS", 2)),
    replayWindowMs: positive(env, "WEBHOOK_REPLAY_WINDOW_MS", 60 * 60_000),
    maxShardAddresses: Math.min(100_000, Math.floor(positive(env, "WEBHOOK_MAX_ADDRESSES_PER_SHARD", 50_000))),
    syncOnEvent: env.WEBHOOK_SYNC_ON_EVENT !== "false",
    maxSyncAccountsPerEvent: Math.floor(positive(env, "WEBHOOK_MAX_SYNC_ACCOUNTS_PER_EVENT", 25)),
    probeIntervalMs: positive(env, "WEBHOOK_PROBE_INTERVAL_MS", 60_000),
    heartbeatIntervalMs: positive(env, "WEBHOOK_HEARTBEAT_INTERVAL_MS", 15_000),
    downAfterMs: positive(env, "WEBHOOK_DOWN_AFTER_MS", 120_000),
    fullReconcileMaxAccounts: Math.floor(positive(env, "WEBHOOK_FULL_RECONCILE_MAX_ACCOUNTS", 5_000)),
    fullReconcilePerSecond: positive(env, "WEBHOOK_FULL_RECONCILE_PER_SECOND", 5)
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

const CHAIN_ID_NETWORKS: Record<number, string> = Object.fromEntries(
  Object.entries(ALCHEMY_NETWORK_CHAIN_IDS).map(([network, chainId]) => [chainId, network])
);

/** The Alchemy webhook network name for a chain id, or undefined when Alchemy webhooks do not cover it. */
export function alchemyNetworkFor(chainId: number): string | undefined {
  return CHAIN_ID_NETWORKS[chainId];
}

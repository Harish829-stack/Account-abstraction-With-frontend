/** What went wrong with an upstream call. Drives retry, failover and breaker decisions. */
export type RpcErrorKind =
  | "rate_limited"      // 429 / "too many requests": back off this member, try another
  | "quota"             // daily/monthly cap: park this member for minutes, not seconds
  | "range_limit"       // eth_getLogs window or result-size cap: caller must split
  | "timeout"           // no answer in time
  | "network"           // DNS, connection reset, TLS
  | "server"            // 5xx, malformed body
  | "auth"              // 401/403: key invalid, park this member
  | "unsupported"       // method not available on this member (-32601): try another
  | "deterministic"     // revert, bad params, nonce too low: same answer everywhere, never retry
  | "denied"            // blocked by our own method deny-list
  | "unavailable";      // no member could be used within the deadline

export class RpcError extends Error {
  constructor(
    message: string,
    readonly kind: RpcErrorKind,
    readonly method: string,
    readonly details: {
      status?: number;
      code?: number;
      /** Largest block range the provider says it accepts, when it told us. */
      maxRange?: number;
      retryAfterMs?: number;
      /** True when a write may have reached the node even though we saw a failure. */
      ambiguous?: boolean;
      /** Revert data the node returned (hex). Callers need it to decode custom errors such as FailedOp. */
      data?: string;
    } = {}
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export interface RpcCallOptions {
  /** Total deadline across every attempt. Defaults to the gateway timeout. */
  timeoutMs?: number;
  /** Skip the response cache for this call. */
  noCache?: boolean;
  /**
   * Marks a write as idempotent and gives the value to return if a later member says it already has it
   * (e.g. the UserOperation hash for eth_sendUserOperation). Idempotent writes may fail over to another member.
   */
  idempotentResult?: unknown;
}

export interface RpcGatewayConfig {
  enabled: boolean;
  /** Deadline for one call across all attempts. */
  timeoutMs: number;
  /** Deadline for a single upstream request. */
  attemptTimeoutMs: number;
  /** Attempts per call across all members. */
  maxAttempts: number;
  defaultRps: number;
  burstSeconds: number;
  providerRps: Record<string, number>;
  /** How long a call may queue for a rate-limit token before giving up on that member. */
  maxQueueWaitMs: number;
  breakerFailureThreshold: number;
  breakerCooldownMs: number;
  breakerMaxCooldownMs: number;
  quotaCooldownMs: number;
  /** Starting guess for eth_getLogs block range. Learned down on provider errors. */
  logsInitialRange: number;
  logsMinRange: number;
  cacheMaxEntries: number;
}

export interface UpstreamStatus {
  label: string;
  provider: string;
  state: "closed" | "open" | "half_open";
  parkedForMs: number;
  inflight: number;
  tokens: number;
  requests: number;
  failures: number;
  errorRate: number;
  latencyMs: number | null;
  lastBlock: number | null;
  logsMaxRange: number | null;
  lastErrorKind: RpcErrorKind | null;
  /** Chain id the member reported when it is on the wrong network (member excluded), else null. */
  wrongChainId: number | null;
}

export interface PoolStatus {
  chain: string;
  members: UpstreamStatus[];
}

export type Clock = () => number;
export type Sleep = (ms: number) => Promise<void>;
export type FetchLike = (input: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

import { Injectable } from "@nestjs/common";
import { OwnershipService } from "../auth/ownership.service";
import type { AuthSession } from "../auth/auth.service";
import { loadProxyConfig } from "./proxy.config";

/** JSON-RPC error the proxies return. `code` follows JSON-RPC 2.0 / ERC-7769 where one applies. */
export class JsonRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL = -32603;
/** Server-defined: the caller may not act for this smart account. */
export const RPC_UNAUTHORIZED = -32001;
/** Server-defined: the paymaster policy declined to sponsor. */
export const RPC_SPONSORSHIP_DENIED = -32002;
/** Server-defined: per-wallet request rate exceeded. */
export const RPC_RATE_LIMITED = -32005;
/** Server-defined: upstream bundler / paymaster unavailable. */
export const RPC_UPSTREAM_UNAVAILABLE = -32010;

/**
 * Caches successful on-chain ownership checks for a short time. requireOwner costs 2-4 RPC calls; a wallet doing
 * estimate -> stub -> sign -> data -> send would otherwise pay that five times for one operation.
 * Only successes are cached, keyed by (wallet, chain, account), so a failure is always re-checked.
 */
@Injectable()
export class OwnershipCache {
  private readonly ttlMs = loadProxyConfig().ownershipCacheMs;
  private readonly entries = new Map<string, number>();

  constructor(private readonly ownership: OwnershipService) {}

  async requireOwner(session: AuthSession, account: string, chainId: number, now = Date.now()): Promise<void> {
    const key = `${session.sub}|${chainId}|${account.toLowerCase()}`;
    const until = this.entries.get(key);
    if (until !== undefined && until > now) return;
    try {
      await this.ownership.requireOwner(session, account, chainId);
    } catch (error) {
      this.entries.delete(key);
      throw error;
    }
    if (this.entries.size > 10_000) this.entries.clear();
    this.entries.set(key, now + this.ttlMs);
  }
}

/** Per-wallet token bucket so one user (or a runaway agent) cannot burn the provider key's budget. */
@Injectable()
export class PerUserRateLimiter {
  private readonly rps = loadProxyConfig().perUserRps;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  take(subject: string, now = Date.now()): boolean {
    const burst = this.rps * 3;
    const bucket = this.buckets.get(subject) ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * this.rps);
    bucket.at = now;
    if (bucket.tokens < 1) {
      this.buckets.set(subject, bucket);
      return false;
    }
    bucket.tokens -= 1;
    if (this.buckets.size > 50_000) this.buckets.clear();
    this.buckets.set(subject, bucket);
    return true;
  }
}

import { getRpcGateway } from "./rpc";

export interface JsonRpcResponse<T> {
  result?: T;
  error?: { message?: string };
}

/**
 * Single entry point for JSON-RPC. Goes through the shared gateway, which adds failover to fallback
 * endpoints, a per-provider request budget, circuit breaking and safe caching. `url` is the chain's
 * primary endpoint and also identifies its pool; unknown URLs get a single-endpoint pool.
 */
export async function jsonRpcCall<T>(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs = 12_000
): Promise<T | null> {
  return getRpcGateway().call<T>(url, method, params, { timeoutMs });
}

export function toRpcQuantity(value: number): string {
  return `0x${value.toString(16)}`;
}

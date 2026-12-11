/**
 * multicall.ts
 *
 * One `eth_call` for many reads (Multicall3 `aggregate3`). Every read in the batch is answered from the same block,
 * and the block number comes back in the same response, so a cached value can be stamped with the block it describes.
 *
 * Multicall3 lives at the same address on almost every chain, but not on a fresh local dev chain. A chain without it
 * answers "0x"; that is remembered for a while so we do not probe on every sync, and callers fall back to single reads.
 */

import { Interface } from "ethers";
import { jsonRpcCall } from "./json-rpc";

/** Canonical Multicall3 deployment (same address on Ethereum, L2s and most testnets). */
export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

const MULTICALL = new Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
  "function getBlockNumber() view returns (uint256 blockNumber)"
]);

export interface MulticallCall {
  target: string;
  callData: string;
  /** Default true: one failing read does not fail the batch. */
  allowFailure?: boolean;
}

export interface MulticallResult {
  success: boolean;
  returnData: string;
}

export interface MulticallBatch {
  block: number;
  /** Results in the same order as the calls passed in. */
  results: MulticallResult[];
}

/** How long a chain without Multicall3 is remembered as such. */
const UNSUPPORTED_TTL_MS = Number(process.env.MULTICALL_UNSUPPORTED_TTL_MS) > 0 ? Number(process.env.MULTICALL_UNSUPPORTED_TTL_MS) : 10 * 60_000;
const MAX_REMEMBERED_ENDPOINTS = 200;
const unsupportedUntil = new Map<string, number>();

export function multicallAddress(): string {
  const configured = process.env.MULTICALL3_ADDRESS;
  return configured && /^0x[0-9a-fA-F]{40}$/.test(configured) ? configured : MULTICALL3_ADDRESS;
}

/** Test helper. */
export function resetMulticallSupportCache(): void {
  unsupportedUntil.clear();
}

export const encodeEthBalance = (address: string): string => MULTICALL.encodeFunctionData("getEthBalance", [address]);

export function decodeUint(result: MulticallResult | undefined): bigint | undefined {
  if (!result?.success || result.returnData.length < 66) return undefined;
  return BigInt(result.returnData.slice(0, 66));
}

/**
 * Runs the calls in one `eth_call`. Returns `undefined` when Multicall3 is not usable on this endpoint (not deployed,
 * unusable response, or the RPC call itself failed); the caller then reads one value at a time. A failure of the RPC
 * call is not remembered, a missing contract is.
 */
export async function aggregate3(rpcUrl: string, calls: readonly MulticallCall[], timeoutMs = 10_000): Promise<MulticallBatch | undefined> {
  if (calls.length === 0) return { block: 0, results: [] };
  const now = Date.now();
  const skipUntil = unsupportedUntil.get(rpcUrl);
  if (skipUntil !== undefined) {
    if (skipUntil > now) return undefined;
    unsupportedUntil.delete(rpcUrl);
  }

  const address = multicallAddress();
  // Call 0 is the block number, answered by the multicall contract itself.
  const all = [
    { target: address, allowFailure: false, callData: MULTICALL.encodeFunctionData("getBlockNumber") },
    ...calls.map((call) => ({ target: call.target, allowFailure: call.allowFailure ?? true, callData: call.callData }))
  ];

  let out: string | null;
  try {
    out = await jsonRpcCall<string>(rpcUrl, "eth_call", [{ to: address, data: MULTICALL.encodeFunctionData("aggregate3", [all]) }, "latest"], timeoutMs);
  } catch {
    return undefined;
  }
  if (out === null || out === undefined) return undefined;
  if (out === "0x") {
    // No contract at the multicall address on this chain.
    if (unsupportedUntil.size >= MAX_REMEMBERED_ENDPOINTS) unsupportedUntil.delete(unsupportedUntil.keys().next().value as string);
    unsupportedUntil.set(rpcUrl, now + UNSUPPORTED_TTL_MS);
    return undefined;
  }

  try {
    const [decoded] = MULTICALL.decodeFunctionResult("aggregate3", out);
    const results: MulticallResult[] = Array.from(decoded as ArrayLike<{ success: boolean; returnData: string }>, (r) => ({
      success: Boolean(r.success), returnData: String(r.returnData)
    }));
    if (results.length !== all.length) return undefined;
    const block = decodeUint(results[0]);
    if (block === undefined || block > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return { block: Number(block), results: results.slice(1) };
  } catch {
    return undefined;
  }
}

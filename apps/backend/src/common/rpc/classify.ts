import { RpcError, type RpcErrorKind } from "./types";

const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"')]+/gi;
// Long opaque tokens containing a digit look like API keys (plain identifiers such as custom error names stay). 0x-prefixed values (hashes, addresses, calldata) are not secrets and stay readable.
const KEY_PATTERN = /\b(?!0x)(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}\b/g;

/** Error text can echo the request URL, and RPC URLs carry API keys. Strip before it is stored or logged. */
export function sanitizeRpcMessage(message: string, max = 200): string {
  return message.replace(URL_PATTERN, "[url]").replace(KEY_PATTERN, "[redacted]").slice(0, max);
}

/** Pulls "up to a 10 block range" or "max 2000 blocks" style hints out of provider errors. */
export function parseMaxRange(message: string): number | undefined {
  const patterns = [
    /up to a (\d[\d,]*) block range/i,
    /(?:max(?:imum)?|limit)[^0-9]{0,24}(\d[\d,]*)\s*blocks?/i,
    /range (?:is )?(?:limited|capped) to (\d[\d,]*)/i,
    /(\d[\d,]*)[- ]block(?:s)? (?:range|limit|window)/i,
    /block range (?:should be )?(?:less than|<=?|at most) (\d[\d,]*)/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (!match) continue;
    const value = Number(match[1].replace(/,/g, ""));
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

const RANGE_TEXT = /block range|range (?:is )?too (?:large|wide)|exceed(?:s|ed)? (?:the )?max(?:imum)? (?:block|range)|query returned more than|too many results|response size (?:exceeded|should not)|log response size|more than \d[\d,]* results|limited to a \d+ range|eth_getlogs is limited|specify less number of address/i;
const QUOTA_TEXT = /daily request count|monthly capacity|monthly (?:limit|quota)|quota (?:exceeded|exhausted)|exceeded your (?:monthly|daily)|capacity limit exceeded|plan limit|out of (?:credits|requests)/i;
const RATE_TEXT = /rate.?limit|too many requests|exceeded.*(?:compute units|requests per|capacity)|request limit|throttl|limit exceeded/i;
const REVERT_TEXT = /execution reverted|revert|invalid opcode|out of gas|intrinsic gas|insufficient funds|nonce too (?:low|high)|already known|replacement transaction underpriced|transaction underpriced|invalid (?:params|argument|signature|sender)|stack (?:overflow|underflow)|gas required exceeds|max fee per gas less than|AA\d{2}/i;

const EXECUTION_REVERTED = /execution reverted|\bAA[1-9]\d\b/i;
/**
 * ERC-4337 bundler error codes (ERC-7769): rejected by EntryPoint/paymaster/opcode rules, time range, stake,
 * aggregator, signature, and estimation reverts. All are properties of the UserOperation, not of the node.
 * -32504 ("paymaster or account throttled/banned") is about reputation, not our request rate.
 */
const BUNDLER_DETERMINISTIC_CODES = new Set([-32500, -32501, -32502, -32503, -32504, -32505, -32506, -32507, -32521]);

export interface ClassifyInput {
  method: string;
  status?: number;
  code?: number;
  message?: string;
  aborted?: boolean;
  networkFailure?: boolean;
  retryAfterHeader?: string | null;
  /** error.data from the node, kept only when it is plain hex revert data. */
  data?: unknown;
}

function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 300) * 1000;
  const when = Date.parse(value);
  if (!Number.isNaN(when)) return Math.min(Math.max(0, when - Date.now()), 300_000);
  return undefined;
}

/**
 * Decides what a failure means. Order matters: range and quota text show up inside 200/429/-32000 responses
 * from different providers, so text wins over status where the text is unambiguous.
 */
export function classifyRpcFailure(input: ClassifyInput): RpcError {
  const message = sanitizeRpcMessage(input.message || "");
  const { method, status, code } = input;
  const retryAfterMs = parseRetryAfter(input.retryAfterHeader);
  const data = typeof input.data === "string" && /^0x[0-9a-fA-F]*$/.test(input.data) && input.data.length <= 65_536 ? input.data : undefined;
  const make = (kind: RpcErrorKind, extra: ConstructorParameters<typeof RpcError>[3] = {}) =>
    new RpcError(message || `${method} ${kind}`, kind, method, { status, code, retryAfterMs, ...(data ? { data } : {}), ...extra });

  if (input.aborted) return make("timeout");
  if (input.networkFailure) return make("network");

  if (status === 401 || status === 403) return make("auth");
  // A revert (or a bundler's ERC-4337 validation error) is the same answer on every node. It is checked before the
  // quota / rate text because revert reasons are attacker-controlled: a contract reverting with "quota exceeded"
  // must not be able to park our upstreams. A real HTTP 429 still wins.
  if (status !== 429 && (code === 3 || (typeof code === "number" && BUNDLER_DETERMINISTIC_CODES.has(code)) || EXECUTION_REVERTED.test(message))) {
    return make("deterministic");
  }
  if (QUOTA_TEXT.test(message)) return make("quota");
  if (method === "eth_getLogs" && RANGE_TEXT.test(message)) return make("range_limit", { maxRange: parseMaxRange(message) });
  if (status === 429 || RATE_TEXT.test(message) || code === -32005 || code === 429) return make("rate_limited");
  if (code === -32601 || (status === 404 && !message)) return make("unsupported");
  if (typeof status === "number" && status >= 500) return make("server");
  if (typeof status === "number" && status >= 400) return make("server");
  if (code === -32700) return make("server");
  if (typeof code === "number") {
    if (code === -32602 || code === -32600 || code === 3 || code === -32015) return make("deterministic");
    if (REVERT_TEXT.test(message)) return make("deterministic");
    // -32000 / -32603 are catch-alls. Without a recognisable cause treat as a node-side problem and let another member answer.
    return make("server");
  }
  return REVERT_TEXT.test(message) ? make("deterministic") : make("server");
}

const WRITE_METHODS = new Set(["eth_sendrawtransaction", "eth_senduseroperation", "eth_sendtransaction"]);
export function isWriteMethod(method: string): boolean {
  return WRITE_METHODS.has(method.toLowerCase());
}

/** Methods that are never forwarded: they expose node admin surface or need keys held by the node. */
const DENY_PREFIXES = ["debug_", "admin_", "personal_", "miner_", "txpool_", "engine_", "trace_", "anvil_", "hardhat_", "evm_"];
const DENY_EXACT = new Set(["eth_accounts", "eth_sign", "eth_signtransaction", "eth_sendtransaction", "eth_coinbase"]);
export function isDeniedMethod(method: string): boolean {
  const lower = method.toLowerCase();
  return DENY_EXACT.has(lower) || DENY_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

import { getAddress } from "ethers";
import { parseUrlList } from "../common/rpc";

type Env = Record<string, string | undefined>;

export interface SponsorPolicy {
  /** Largest worst-case gas cost (wei) sponsored for one UserOperation. */
  maxCostWeiPerOp: bigint;
  /** Sponsored operations per smart account in a rolling 24h window. */
  maxOpsPerAccountPerDay: number;
  /** Sponsored worst-case wei per smart account in a rolling 24h window. */
  maxWeiPerAccountPerDay: bigint;
  /** Sponsored worst-case wei for the whole chain in a rolling 24h window (protects the paymaster deposit). */
  maxWeiPerChainPerDay: bigint;
  /** Sponsor account deployment (factory/initCode). Only the canonical Nexus factory is ever accepted. */
  allowDeployment: boolean;
  /** When set, every inner call of an ERC-7579 execute must target one of these contracts. */
  allowedTargets: Set<string> | null;
  /** Native value moved by a sponsored op must be zero unless explicitly allowed. */
  allowValueTransfer: boolean;
}

export interface ChainPaymasterConfig {
  chainId: number;
  /** Upstream ERC-7677 service (Pimlico, Alchemy Gas Manager, ...). Holds an API key: never exposed. */
  sponsorUrl: string | null;
  /** Server-side context sent upstream (e.g. sponsorship policy id). Client context never replaces it. */
  sponsorContext: Record<string, unknown> | null;
  /** If set, the upstream may only answer with one of these paymaster addresses. */
  allowedSponsorPaymasters: Set<string> | null;
  /** Fallback paymasterPostOpGasLimit when an upstream omits it (ERC-7677 requires it for v0.7). */
  defaultPostOpGas: bigint;
  /** Our own MultiTokenPaymaster (user pays gas in ERC-20) on this chain, if deployed. */
  erc20Paymaster: string | null;
  erc20Tokens: Set<string>;
  erc20VerificationGas: bigint;
  erc20PostOpGas: bigint;
  policy: SponsorPolicy;
}

export interface ProxyConfig {
  bundlerProxyEnabled: boolean;
  paymasterProxyEnabled: boolean;
  sponsorName: string;
  /** Extra bundler read methods (no params) that are safe to forward, e.g. gas price helpers. */
  extraBundlerMethods: Set<string>;
  /** Requests per second per signed-in wallet across both proxies. */
  perUserRps: number;
  ownershipCacheMs: number;
  chain(chainId: number, defaults?: { erc20Paymaster?: string | null; erc20Tokens?: string[] }): ChainPaymasterConfig;
}

function int(env: Env, name: string, fallback: number): number {
  const parsed = Number(env[name]);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function wei(env: Env, name: string, fallback: bigint): bigint {
  const raw = env[name];
  if (!raw) return fallback;
  try {
    const value = BigInt(raw);
    return value >= 0n ? value : fallback;
  } catch {
    return fallback;
  }
}

function addresses(raw: string | undefined): Set<string> | null {
  const list = (raw || "").split(/[\s,]+/).filter((item) => /^0x[0-9a-fA-F]{40}$/.test(item)).map((item) => getAddress(item));
  return list.length > 0 ? new Set(list) : null;
}

function jsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Per-chain values read as CHAIN_<id>_<NAME>, falling back to the global <NAME>. */
export function loadProxyConfig(env: Env = process.env): ProxyConfig {
  const pick = (chainId: number, name: string) => env[`CHAIN_${chainId}_${name}`] ?? env[name];
  return {
    bundlerProxyEnabled: env.BUNDLER_PROXY_ENABLED !== "false",
    paymasterProxyEnabled: env.PAYMASTER_PROXY_ENABLED !== "false",
    sponsorName: (env.PAYMASTER_SPONSOR_NAME || "Agentic Wallet").slice(0, 64),
    extraBundlerMethods: new Set((env.BUNDLER_PROXY_EXTRA_METHODS ?? "pimlico_getUserOperationGasPrice,rundler_maxPriorityFeePerGas")
      .split(",").map((m) => m.trim()).filter((m) => /^[a-z]+_[A-Za-z]+$/.test(m))),
    perUserRps: int(env, "AA_PROXY_USER_RPS", 10) || 10,
    ownershipCacheMs: int(env, "AA_PROXY_OWNERSHIP_CACHE_MS", 60_000),
    chain(chainId, defaults = {}) {
      const sponsorUrl = parseUrlList(pick(chainId, "PAYMASTER_SERVICE_URL"))[0] ?? null;
      const erc20 = pick(chainId, "PAYMASTER_ERC20_ADDRESS") ?? defaults.erc20Paymaster ?? null;
      const tokens = addresses(pick(chainId, "PAYMASTER_ERC20_TOKENS")) ?? addresses((defaults.erc20Tokens ?? []).join(",")) ?? new Set<string>();
      return {
        chainId,
        sponsorUrl,
        sponsorContext: jsonObject(pick(chainId, "PAYMASTER_SERVICE_CONTEXT")),
        allowedSponsorPaymasters: addresses(pick(chainId, "PAYMASTER_ALLOWED_ADDRESSES")),
        defaultPostOpGas: wei({ v: pick(chainId, "PAYMASTER_DEFAULT_POSTOP_GAS") }, "v", 50_000n),
        erc20Paymaster: erc20 && /^0x[0-9a-fA-F]{40}$/.test(erc20) ? getAddress(erc20) : null,
        erc20Tokens: tokens,
        erc20VerificationGas: wei({ v: pick(chainId, "PAYMASTER_ERC20_VERIFICATION_GAS") }, "v", 150_000n),
        erc20PostOpGas: wei({ v: pick(chainId, "PAYMASTER_ERC20_POSTOP_GAS") }, "v", 120_000n),
        policy: {
          maxCostWeiPerOp: wei({ v: pick(chainId, "SPONSOR_MAX_COST_WEI_PER_OP") }, "v", 5_000_000_000_000_000n),
          maxOpsPerAccountPerDay: int({ v: pick(chainId, "SPONSOR_MAX_OPS_PER_ACCOUNT_PER_DAY") }, "v", 20),
          maxWeiPerAccountPerDay: wei({ v: pick(chainId, "SPONSOR_MAX_WEI_PER_ACCOUNT_PER_DAY") }, "v", 20_000_000_000_000_000n),
          maxWeiPerChainPerDay: wei({ v: pick(chainId, "SPONSOR_MAX_WEI_PER_CHAIN_PER_DAY") }, "v", 500_000_000_000_000_000n),
          allowDeployment: pick(chainId, "SPONSOR_ALLOW_DEPLOYMENT") !== "false",
          allowedTargets: addresses(pick(chainId, "SPONSOR_ALLOWED_TARGETS")),
          allowValueTransfer: pick(chainId, "SPONSOR_ALLOW_VALUE_TRANSFER") === "true"
        }
      };
    }
  };
}

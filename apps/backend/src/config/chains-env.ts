import catalogJson from "./chain-catalog.json";
import type { ChainContractKey, SerializedChainConfig } from "./config.types";

interface CatalogEntry {
  name: string;
  slug: string;
  isTestnet: boolean;
  defaultRpcUrl: string;
  explorerUrl: string;
  explorerApiUrl: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  minPriorityFeeWei: string;
  minFeeWei: string;
  defaults: Partial<Record<ChainContractKey, string>>;
}

const CATALOG = catalogJson.chains as unknown as Record<string, CatalogEntry>;

/** env var suffix -> contract key returned by GET /config */
const CONTRACT_ENV: Record<string, ChainContractKey> = {
  PAYMASTER: "paymaster",
  USDC_TOKEN: "usdcToken",
  WETH_TOKEN: "wethToken",
  EURC_TOKEN: "eurcToken",
  PRICE_FEED: "priceFeed",
  MULTISIG_PROXY: "multisigProxy",
  AAVE_POOL: "aavePool",
  UNISWAP_ROUTER: "uniswapRouter",
  UNISWAP_QUOTER: "uniswapQuoter"
};

/** Chain ids enabled for THIS service, read from ENABLED_CHAIN_IDS (comma separated). */
export function getEnabledChainIds(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = (env.ENABLED_CHAIN_IDS || "").trim();
  if (!raw) return [];
  const ids = raw.split(",").map((part) => part.trim()).filter(Boolean).map(Number);
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`ENABLED_CHAIN_IDS contains an invalid chain id: ${id}`);
    if (!CATALOG[String(id)]) throw new Error(`ENABLED_CHAIN_IDS lists chain ${id}, which is not in chain-catalog.json`);
  }
  return Array.from(new Set(ids));
}

export function isChainEnabled(chainId: number, env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnabledChainIds(env).includes(Number(chainId));
}

export function describeEnabledChains(env: NodeJS.ProcessEnv = process.env): string {
  const ids = getEnabledChainIds(env);
  if (ids.length === 0) return "none (set ENABLED_CHAIN_IDS)";
  return ids.map((id) => `${CATALOG[String(id)].name} (${id})`).join(", ");
}

/** Every catalog chain, with env overrides applied. Chains not in ENABLED_CHAIN_IDS are inactive. */
export function buildChainSeed(env: NodeJS.ProcessEnv = process.env): SerializedChainConfig[] {
  const enabled = new Set(getEnabledChainIds(env));
  return Object.entries(CATALOG).map(([idText, entry]) => {
    const chainId = Number(idText);
    const isEnabled = enabled.has(chainId);
    const read = (suffix: string) => (env[`CHAIN_${chainId}_${suffix}`] || "").trim();
    const contracts: Partial<Record<ChainContractKey, string>> = {};
    for (const [suffix, key] of Object.entries(CONTRACT_ENV)) {
      const value = read(suffix) || entry.defaults[key];
      if (value) contracts[key] = value;
    }
    return {
      chainId,
      name: entry.name,
      isTestnet: entry.isTestnet,
      isActive: isEnabled,
      viewOnly: !isEnabled,
      rpcUrl: isEnabled ? read("RPC_URL") || entry.defaultRpcUrl : "",
      bundlerUrl: isEnabled ? read("BUNDLER_URL") : "",
      explorerUrl: (read("EXPLORER_URL") || entry.explorerUrl).replace(/\/$/, ""),
      explorerApiUrl: entry.explorerApiUrl,
      explorerApiChainId: chainId,
      nativeCurrency: entry.nativeCurrency,
      minPriorityFeeWei: entry.minPriorityFeeWei,
      minFeeWei: entry.minFeeWei,
      contracts: isEnabled ? contracts : {}
    };
  });
}

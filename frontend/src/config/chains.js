import { readStoredJson, writeStoredJson } from "../utils/storage";
import { NEXUS, SMART_SESSIONS } from "../utils/nexus";
import catalog from "./chain-catalog.json";

const env = import.meta.env;

// Which chains this frontend serves is decided by VITE_ENABLED_CHAIN_IDS in frontend/.env
// (comma separated, first one is the default unless VITE_DEFAULT_CHAIN_ID names another).
// Per-chain values come from VITE_CHAIN_<id>_* (RPC_URL, BUNDLER_URL, EXPLORER_URL, PAYMASTER,
// USDC_TOKEN, WETH_TOKEN, PRICE_FEED, MULTISIG_PROXY, AAVE_POOL, UNISWAP_ROUTER, UNISWAP_QUOTER).
const CONTRACT_ENV = {
  PAYMASTER: "paymaster",
  USDC_TOKEN: "usdcToken",
  WETH_TOKEN: "wethToken",
  EURC_TOKEN: "eurcToken",
  PRICE_FEED: "priceFeed",
  MULTISIG_PROXY: "multisigProxy",
  AAVE_POOL: "aavePool",
  UNISWAP_ROUTER: "uniswapRouter",
  UNISWAP_QUOTER: "uniswapQuoter",
};

export function parseEnabledChainIds(raw) {
  const ids = String(raw || "").split(",").map((part) => part.trim()).filter(Boolean).map(Number);
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || !catalog.chains[String(id)]) {
      throw new Error(`VITE_ENABLED_CHAIN_IDS lists chain ${id}, which is not in chain-catalog.json`);
    }
  }
  return Array.from(new Set(ids));
}

const ENABLED_CHAIN_IDS = parseEnabledChainIds(env.VITE_ENABLED_CHAIN_IDS);
if (ENABLED_CHAIN_IDS.length === 0) {
  console.error("VITE_ENABLED_CHAIN_IDS is empty: set it in frontend/.env (for example 84532 for Base Sepolia).");
}
const requestedDefault = Number(env.VITE_DEFAULT_CHAIN_ID);
const DEFAULT_CHAIN_ID = ENABLED_CHAIN_IDS.includes(requestedDefault) ? requestedDefault : ENABLED_CHAIN_IDS[0];

// Official Nexus 1.3.3 + SmartSessions addresses are canonical constants (never from env or the
// config API). Only the project's own v2 modules are deployment-specific.
const CANONICAL_SHARED_CONTRACTS = Object.freeze({
  ENTRY_POINT: NEXUS.ENTRY_POINT_V07,
  FACTORY: NEXUS.FACTORY,
  NEXUS_IMPLEMENTATION: NEXUS.IMPLEMENTATION,
  NEXUS_BOOTSTRAP: NEXUS.BOOTSTRAP,
  K1_VALIDATOR: NEXUS.K1_MEE_VALIDATOR,
  SMART_SESSIONS,
});
const RETIRED_SHARED_CONTRACT_KEYS = ["CREATE3_FACTORY", "OLD_EOA_FACTORY", "SESSION_KEY_VALIDATOR", "WEBAUTHN_VALIDATOR_OLD", "K1_VALIDATOR_FACTORY"];

export const SHARED_CONTRACTS = {
  ...CANONICAL_SHARED_CONTRACTS,
  SOCIAL_RECOVERY_VALIDATOR: env.VITE_SOCIAL_RECOVERY_VALIDATOR,
  WEBAUTHN_VALIDATOR: env.VITE_WEBAUTHN_VALIDATOR,
};

function buildChain(chainId) {
  const entry = catalog.chains[String(chainId)];
  const read = (suffix) => String(env[`VITE_CHAIN_${chainId}_${suffix}`] || "").trim();
  const contracts = {};
  for (const [suffix, key] of Object.entries(CONTRACT_ENV)) {
    const value = read(suffix) || entry.defaults[key];
    if (value) contracts[key] = value;
  }
  const rpcUrl = read("RPC_URL") || entry.defaultRpcUrl;
  const explorerUrl = (read("EXPLORER_URL") || entry.explorerUrl).replace(/\/$/, "");
  return {
    chainId,
    name: entry.name,
    isTestnet: entry.isTestnet,
    isActive: true,
    viewOnly: false,
    rpcUrl,
    bundlerUrl: read("BUNDLER_URL"),
    explorerUrl,
    explorerApiUrl: entry.explorerApiUrl,
    explorerApiChainId: chainId,
    nativeCurrency: entry.nativeCurrency,
    minPriorityFeeWei: entry.minPriorityFeeWei,
    minFeeWei: entry.minFeeWei,
    contracts,
    switchNetwork: {
      chainName: entry.name,
      rpcUrls: [rpcUrl],
      blockExplorerUrls: [explorerUrl],
    },
  };
}

export const CHAIN_REGISTRY = ENABLED_CHAIN_IDS.map(buildChain);

const CONFIG_CACHE_KEY = "aa_wallet_config";
let configLoadPromise = null;

function getConfigApiBase() {
  return (env.VITE_CONFIG_API_URL || "").replace(/\/$/, "");
}

function readCachedConfig() {
  try {
    return readStoredJson(CONFIG_CACHE_KEY, null, (value) => value && typeof value === "object");
  } catch {
    return null;
  }
}

function writeCachedConfig(config) {
  try {
    writeStoredJson(CONFIG_CACHE_KEY, config);
  } catch {
    // Cache writes are best-effort only.
  }
}

function applyRemoteConfig(config) {
  if (!config || !Array.isArray(config.chains)) return;

  const staticByChainId = new Map(CHAIN_REGISTRY.map((chain) => [chain.chainId, chain]));
  const remoteChains = config.chains
    .filter((chain) => ENABLED_CHAIN_IDS.includes(Number(chain.chainId)))
    .map((chain) => {
    const staticChain = staticByChainId.get(chain.chainId) || {};
    return {
      ...staticChain,
      ...chain,
      // Priority to local frontend .env for RPCs (to support WSS override)
      rpcUrl: staticChain.rpcUrl || chain.rpcUrl,
      bundlerUrl: staticChain.bundlerUrl || chain.bundlerUrl,
      explorerUrl: staticChain.explorerUrl || chain.explorerUrl,
      contracts: { ...(chain.contracts || {}), ...(staticChain.contracts || {}) },
      isActive: true,
      viewOnly: false,
    };
  });

  if (remoteChains.length === 0) return;

  CHAIN_REGISTRY.splice(0, CHAIN_REGISTRY.length, ...remoteChains);

  if (config.sharedContracts && typeof config.sharedContracts === "object") {
    Object.assign(SHARED_CONTRACTS, config.sharedContracts);
    for (const key of RETIRED_SHARED_CONTRACT_KEYS) delete SHARED_CONTRACTS[key];
    Object.assign(SHARED_CONTRACTS, CANONICAL_SHARED_CONTRACTS);
  }
}

async function loadRemoteConfig() {
  if (configLoadPromise) return configLoadPromise;

  const base = getConfigApiBase();
  if (!base) return null;

  configLoadPromise = (async () => {
    try {
      const res = await fetch(`${base}/config`, {
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) return null;

      const config = await res.json();
      applyRemoteConfig(config);
      writeCachedConfig(config);
      window.dispatchEvent(new CustomEvent("aa-config-updated"));
      return config;
    } catch {
      return null;
    } finally {
      configLoadPromise = null;
    }
  })();

  return configLoadPromise;
}

export async function refreshRemoteConfig() {
  configLoadPromise = null;
  return loadRemoteConfig();
}

applyRemoteConfig(readCachedConfig());
void loadRemoteConfig();

export function getSupportedChains() {
  return CHAIN_REGISTRY.filter((chain) => chain.isActive && !chain.viewOnly);
}

export function getSupportedChainIds(options) {
  return getSupportedChains(options).map((chain) => chain.chainId);
}

export function getDefaultChainId() {
  return DEFAULT_CHAIN_ID;
}

export function getDefaultChainName() {
  return getChainConfig(DEFAULT_CHAIN_ID)?.name || "the configured network";
}

export function getChainConfig(chainId = getDefaultChainId()) {
  const id = Number(chainId);
  return CHAIN_REGISTRY.find((chain) => chain.chainId === id) || null;
}

export function requireChainConfig(chainId = getDefaultChainId()) {
  const chain = getChainConfig(chainId);
  if (!chain) throw new Error(`Unsupported chain: ${chainId}`);
  return chain;
}

export function isSupportedChain(chainId) {
  return getSupportedChainIds().includes(Number(chainId));
}

export function getReadRpcUrl(chainId) {
  return getChainConfig(chainId)?.rpcUrl || "";
}

export function getBundlerUrl(chainId) {
  return getChainConfig(chainId)?.bundlerUrl || "";
}

export function getExplorerOrigins() {
  return CHAIN_REGISTRY.map((chain) => chain.explorerUrl).filter(Boolean);
}

export function getExplorerTxUrl(chainId, txHash) {
  const chain = getChainConfig(chainId);
  return chain && txHash ? `${chain.explorerUrl}/tx/${txHash}` : "";
}

export function getChainContracts(chainId) {
  return getChainConfig(chainId)?.contracts || {};
}

export function getNativeCurrency(chainId) {
  return getChainConfig(chainId)?.nativeCurrency || { name: "Ether", symbol: "ETH", decimals: 18 };
}

export async function getChainRegistry() {
  await loadRemoteConfig();
  return CHAIN_REGISTRY;
}

export async function getSharedContracts() {
  await loadRemoteConfig();
  return SHARED_CONTRACTS;
}

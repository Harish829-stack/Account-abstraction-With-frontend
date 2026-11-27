import { readStoredJson, writeStoredJson } from "../utils/storage";
import { NEXUS, SMART_SESSIONS } from "../utils/nexus";

const env = import.meta.env;
export const ARBITRUM_SEPOLIA_CHAIN_ID = 421614;
export const ARBITRUM_SEPOLIA_EXPLORER_URL = (env.VITE_ARBITRUM_SEPOLIA_EXPLORER_URL || "https://sepolia.arbiscan.io").replace(/\/$/, "");
const CANONICAL_MOCK_USDC = "0x4665ed736379C8B1BeDe411EBcDA607dd4cab96E";
const SEPOLIA_MOCK_WETH = "0xC558DBdd856501FCd9aaF1E62eae57A9F0629a3c";
const ARBITRUM_SEPOLIA_WETH = "0x980B3b374e3c40ffBf522c74C3470D4E01B7c773";
const AAVE_YIELD_POOL_V2 = "0xd5263f6Bc6fcD4e969E5F4ffF89359989b52831A";
const MOCK_UNISWAP_ROUTER = "0x1e473E7A8C2EB73B744321D4CFD73195B1Ed996F";
const SEPOLIA_UNISWAP_QUOTER = "0xedEa35800073054Fe6b994d240C0303756Bd0453";
const ARBITRUM_SEPOLIA_UNISWAP_QUOTER = "0x27f9712A3d0335c49ae639e1F1C1c52E58c28f2A";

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

const getAmoyBundlerUrl = () => {
  if (env.VITE_PIMLICO_BUNDLER_URL) {
    return env.VITE_PIMLICO_BUNDLER_URL.replace("137", "80002");
  }
  return env.VITE_SKANDHA_RPC_URL?.replace("11155111", "80002") || "";
};

export const CHAIN_REGISTRY = [
  {
    chainId: 11155111,
    name: "Sepolia",
    isTestnet: true,
    isActive: false,
    viewOnly: true,
    rpcUrl: env.VITE_SEPOLIA_RPC_URL,
    bundlerUrl: env.VITE_SEPOLIA_BUNDLER_URL || env.VITE_SKANDHA_RPC_URL,
    explorerUrl: "https://sepolia.etherscan.io",
    explorerApiUrl: "https://api.etherscan.io/v2/api",
    explorerApiChainId: 11155111,
    nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
    minPriorityFeeWei: "1500000000",
    minFeeWei: "5000000000",
    contracts: {
      paymaster: env.VITE_PAYMASTER,
      usdcToken: env.VITE_USDC_TOKEN || CANONICAL_MOCK_USDC,
      wethToken: env.VITE_WETH_TOKEN || SEPOLIA_MOCK_WETH,
      eurcToken: "0x08210f9170f89ab7658f0b5e3ff39b0e03c594d4",
      priceFeed: env.VITE_SEPOLIA_PRICE_FEED || "0x694AA1769357215DE4FAC081bf1f309aDC325306",
      multisigProxy: env.VITE_MULTISIG_PROXY,
      aavePool: env.VITE_AAVE_YIELD_POOL || AAVE_YIELD_POOL_V2,
      uniswapRouter: env.VITE_UNISWAP_ROUTER || MOCK_UNISWAP_ROUTER,
      uniswapQuoter: env.VITE_UNISWAP_QUOTER || SEPOLIA_UNISWAP_QUOTER,
    },
    switchNetwork: {
      chainName: "Sepolia Test Network",
      rpcUrls: [env.VITE_SEPOLIA_RPC_URL || "https://rpc.sepolia.org"],
      blockExplorerUrls: ["https://sepolia.etherscan.io"],
    },
  },
  {
    chainId: 80002,
    name: "Polygon Amoy",
    isTestnet: true,
    isActive: false,
    viewOnly: true,
    rpcUrl: env.VITE_AMOY_RPC_URL,
    bundlerUrl: getAmoyBundlerUrl(),
    explorerUrl: "https://amoy.polygonscan.com",
    explorerApiUrl: "https://api.etherscan.io/v2/api",
    explorerApiChainId: 80002,
    nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
    minPriorityFeeWei: "30000000000",
    minFeeWei: "35000000000",
    contracts: {
      paymaster: env.VITE_PAYMASTER,
      usdcToken: CANONICAL_MOCK_USDC,
      priceFeed: env.VITE_MOCK_AGGREGATOR,
      multisigProxy: env.VITE_MULTISIG_PROXY,
    },
    switchNetwork: {
      chainName: "Polygon Amoy Testnet",
      rpcUrls: [env.VITE_AMOY_RPC_URL || "https://rpc-amoy.polygon.technology/"],
      blockExplorerUrls: ["https://amoy.polygonscan.com/"],
    },
  },
  {
    chainId: 17000,
    name: "Holesky",
    isTestnet: true,
    isActive: false,
    viewOnly: true,
    rpcUrl: "",
    bundlerUrl: "",
    explorerUrl: "https://holesky.etherscan.io",
    explorerApiUrl: "https://api.etherscan.io/v2/api",
    explorerApiChainId: 17000,
    nativeCurrency: { name: "Holesky Ether", symbol: "ETH", decimals: 18 },
    minPriorityFeeWei: "1500000000",
    minFeeWei: "5000000000",
    contracts: {},
    switchNetwork: {
      chainName: "Holesky Testnet",
      rpcUrls: ["https://ethereum-holesky-rpc.publicnode.com"],
      blockExplorerUrls: ["https://holesky.etherscan.io"],
    },
  },
  {
    chainId: 84532,
    name: "Base Sepolia",
    isTestnet: true,
    isActive: false,
    viewOnly: true,
    rpcUrl: "",
    bundlerUrl: "",
    explorerUrl: "https://sepolia.basescan.org",
    explorerApiUrl: "https://api.etherscan.io/v2/api",
    explorerApiChainId: 84532,
    nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
    minPriorityFeeWei: "1500000000",
    minFeeWei: "5000000000",
    contracts: {},
    switchNetwork: {
      chainName: "Base Sepolia",
      rpcUrls: ["https://sepolia.base.org"],
      blockExplorerUrls: ["https://sepolia.basescan.org"],
    },
  },
  {
    chainId: 421614,
    name: "Arbitrum Sepolia",
    isTestnet: true,
    isActive: true,
    viewOnly: false,
    rpcUrl: env.VITE_ARBITRUM_SEPOLIA_RPC_URL || "https://sepolia-rollup.arbitrum.io/rpc",
    bundlerUrl: env.VITE_ARBITRUM_SEPOLIA_BUNDLER_URL || "",
    explorerUrl: ARBITRUM_SEPOLIA_EXPLORER_URL,
    explorerApiUrl: "https://api-sepolia.arbiscan.io/api",
    explorerApiChainId: 421614,
    nativeCurrency: { name: "Arbitrum Sepolia Ether", symbol: "ETH", decimals: 18 },
    minPriorityFeeWei: "150000000",
    minFeeWei: "500000000",
    contracts: {
      paymaster: env.VITE_PAYMASTER,
      usdcToken: env.VITE_USDC_TOKEN || CANONICAL_MOCK_USDC,
      wethToken: env.VITE_WETH_TOKEN || ARBITRUM_SEPOLIA_WETH,
      priceFeed: env.VITE_ARBITRUM_SEPOLIA_PRICE_FEED || "0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165",
      multisigProxy: env.VITE_MULTISIG_PROXY,
      aavePool: env.VITE_AAVE_YIELD_POOL || AAVE_YIELD_POOL_V2,
      uniswapRouter: env.VITE_UNISWAP_ROUTER || MOCK_UNISWAP_ROUTER,
      uniswapQuoter: env.VITE_UNISWAP_QUOTER || ARBITRUM_SEPOLIA_UNISWAP_QUOTER,
    },
    switchNetwork: {
      chainName: "Arbitrum Sepolia",
      rpcUrls: [env.VITE_ARBITRUM_SEPOLIA_RPC_URL || "https://sepolia-rollup.arbitrum.io/rpc"],
      blockExplorerUrls: [ARBITRUM_SEPOLIA_EXPLORER_URL],
    },
  },
  {
    chainId: 11155420,
    name: "Optimism Sepolia",
    isTestnet: true,
    isActive: false,
    viewOnly: true,
    rpcUrl: "",
    bundlerUrl: "",
    explorerUrl: "https://sepolia-optimism.etherscan.io",
    explorerApiUrl: "https://api.etherscan.io/v2/api",
    explorerApiChainId: 11155420,
    nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
    minPriorityFeeWei: "1500000000",
    minFeeWei: "5000000000",
    contracts: {},
    switchNetwork: {
      chainName: "Optimism Sepolia",
      rpcUrls: ["https://sepolia.optimism.io"],
      blockExplorerUrls: ["https://sepolia-optimism.etherscan.io"],
    },
  },
];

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
    .filter((chain) => Number(chain.chainId) === ARBITRUM_SEPOLIA_CHAIN_ID)
    .map((chain) => {
    const staticChain = staticByChainId.get(chain.chainId) || {};
    return {
      ...staticChain,
      ...chain,
      // Priority to local frontend .env for RPCs (to support WSS override)
      rpcUrl: staticChain.rpcUrl || chain.rpcUrl,
      bundlerUrl: staticChain.bundlerUrl || chain.bundlerUrl,
      explorerUrl: ARBITRUM_SEPOLIA_EXPLORER_URL,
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

export function getSupportedChains({ includeViewOnly = false } = {}) {
  return CHAIN_REGISTRY.filter((chain) =>
    chain.chainId === ARBITRUM_SEPOLIA_CHAIN_ID && (chain.isActive || (includeViewOnly && chain.viewOnly))
  );
}

export function getSupportedChainIds(options) {
  return getSupportedChains(options).map((chain) => chain.chainId);
}

export function getDefaultChainId() {
  return ARBITRUM_SEPOLIA_CHAIN_ID;
}

export function getChainConfig(chainId = getDefaultChainId()) {
  const id = Number(chainId);
  if (id !== ARBITRUM_SEPOLIA_CHAIN_ID) return null;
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

export function getExplorerTxUrl(chainId, txHash) {
  return Number(chainId) === ARBITRUM_SEPOLIA_CHAIN_ID && txHash
    ? `${ARBITRUM_SEPOLIA_EXPLORER_URL}/tx/${txHash}`
    : "";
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

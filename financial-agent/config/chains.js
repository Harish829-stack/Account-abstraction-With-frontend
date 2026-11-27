// financial-agent/config/chains.js
// ─────────────────────────────────────────────────────────────────────────────
// Chains this service works on are decided ONLY by financial-agent/.env:
//   ENABLED_CHAIN_IDS=84532            (comma separated; first one is the default unless
//                                       DEFAULT_CHAIN_ID names another)
//   CHAIN_<id>_RPC_URL / _BUNDLER_URL  endpoints
//   CHAIN_<id>_USDC_TOKEN, _WETH_TOKEN, _AAVE_POOL, _UNISWAP_FACTORY, _UNISWAP_ROUTER,
//   CHAIN_<id>_UNISWAP_QUOTER          protocol addresses (catalog defaults fill known gaps)
// Static chain metadata lives in chain-catalog.json (copied from packages/chains).
// ─────────────────────────────────────────────────────────────────────────────

'use strict';

const catalog = require('./chain-catalog.json');

const ENTRY_POINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
// Agent permissions: canonical SmartSessions v1 module (same address on every chain).
const SMART_SESSIONS_V1 = '0x00000000008bDABA73cD9815d79069c247Eb4bDA';

/**
 * @typedef {Object} ChainConfig
 * @property {number} chainId
 * @property {string} name
 * @property {string} nativeSymbol
 * @property {string} rpcUrl
 * @property {string} [bundlerUrl]
 * @property {string} entryPointAddress
 * @property {string} sessionKeyValidatorAddress  SmartSessions v1 module (Nexus 1.3.3 agent sessions)
 * @property {string} [usdcAddress]
 * @property {string} [wethAddress]
 * @property {Array<{symbol: string, address: string, priceSymbol: string}>} tokens
 * @property {string} [uniswapFactoryAddress]
 * @property {string} [uniswapRouterAddress]
 * @property {string} [uniswapQuoterV2Address]
 * @property {string} [aavePoolAddress]
 * @property {string} [aaveDataProviderAddress]
 * @property {string} [aavePoolAddressesProvider]
 */

function parseEnabledChainIds(raw) {
  const ids = String(raw || '').split(',').map((part) => part.trim()).filter(Boolean).map(Number);
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || !catalog.chains[String(id)]) {
      throw new Error(`ENABLED_CHAIN_IDS lists chain ${id}, which is not in chain-catalog.json`);
    }
  }
  return Array.from(new Set(ids));
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ configs: Record<number, ChainConfig>, enabledChainIds: number[], defaultChainId: number|undefined }}
 */
function buildChainConfigs(env = process.env) {
  const enabledChainIds = parseEnabledChainIds(env.ENABLED_CHAIN_IDS);
  const requested = Number(env.DEFAULT_CHAIN_ID);
  const defaultChainId = enabledChainIds.includes(requested) ? requested : enabledChainIds[0];
  const configs = {};
  for (const chainId of enabledChainIds) {
    const entry = catalog.chains[String(chainId)];
    const read = (suffix) => String(env[`CHAIN_${chainId}_${suffix}`] || '').trim();
    const pick = (suffix, key) => read(suffix) || entry.defaults[key] || undefined;
    const usdc = pick('USDC_TOKEN', 'usdcToken');
    const weth = pick('WETH_TOKEN', 'wethToken');
    const aavePool = pick('AAVE_POOL', 'aavePool');
    const tokens = [];
    if (usdc) tokens.push({ symbol: 'USDC', address: usdc, priceSymbol: 'USDC' });
    if (weth) tokens.push({ symbol: 'WETH', address: weth, priceSymbol: 'ETH' });
    if (aavePool) tokens.push({ symbol: 'aUSDC (Aave)', address: aavePool, priceSymbol: 'USDC' });
    configs[chainId] = {
      chainId,
      name: entry.name,
      nativeSymbol: entry.nativeCurrency.symbol,
      rpcUrl: read('RPC_URL') || entry.defaultRpcUrl,
      bundlerUrl: read('BUNDLER_URL') || undefined,
      entryPointAddress: ENTRY_POINT_V07,
      sessionKeyValidatorAddress: SMART_SESSIONS_V1,
      usdcAddress: usdc,
      wethAddress: weth,
      tokens,
      uniswapFactoryAddress: pick('UNISWAP_FACTORY', 'uniswapFactory'),
      uniswapRouterAddress: pick('UNISWAP_ROUTER', 'uniswapRouter'),
      uniswapQuoterV2Address: pick('UNISWAP_QUOTER', 'uniswapQuoter'),
      aavePoolAddress: aavePool,
      aaveDataProviderAddress: undefined,
      aavePoolAddressesProvider: undefined,
    };
  }
  return { configs, enabledChainIds, defaultChainId };
}

const { configs: CHAIN_CONFIGS, enabledChainIds: ENABLED_CHAIN_IDS, defaultChainId: DEFAULT_CHAIN_ID } = buildChainConfigs();

function isChainEnabled(chainId) {
  return Boolean(CHAIN_CONFIGS[Number(chainId)]);
}

function describeEnabledChains() {
  return ENABLED_CHAIN_IDS.map((id) => `${CHAIN_CONFIGS[id].name} (${id})`).join(', ') || 'none (set ENABLED_CHAIN_IDS)';
}

/**
 * Retrieve config for a chain, throwing if it is not enabled.
 * @param {number} chainId
 * @returns {ChainConfig}
 */
function getChainConfig(chainId) {
  const config = CHAIN_CONFIGS[chainId];
  if (!config) {
    throw new Error(`Unsupported chainId ${chainId}. Enabled: ${describeEnabledChains()}`);
  }
  return config;
}

/**
 * Check whether a DeFi feature is available on a chain.
 * @param {number} chainId
 * @param {'aave'|'uniswap'} feature
 * @returns {boolean}
 */
function hasFeature(chainId, feature) {
  const config = CHAIN_CONFIGS[chainId];
  if (!config) return false;
  if (feature === 'aave')    return Boolean(config.aavePoolAddress);
  if (feature === 'uniswap') return Boolean(config.uniswapRouterAddress);
  return false;
}

/**
 * Return all chainIds that support a given feature.
 * @param {'aave'|'uniswap'} feature
 * @returns {number[]}
 */
function chainsWithFeature(feature) {
  return Object.values(CHAIN_CONFIGS)
    .filter(c => hasFeature(c.chainId, feature))
    .map(c => c.chainId);
}

module.exports = {
  CHAIN_CONFIGS, ENABLED_CHAIN_IDS, DEFAULT_CHAIN_ID,
  buildChainConfigs, parseEnabledChainIds, isChainEnabled, describeEnabledChains,
  getChainConfig, hasFeature, chainsWithFeature,
};

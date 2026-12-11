'use strict';
// Which chains this service serves is decided by ENABLED_CHAIN_IDS in chatbot-server/.env
// (comma separated; the first one is the default unless DEFAULT_CHAIN_ID names another).
// Per-chain values come from CHAIN_<id>_RPC_URL, _BUNDLER_URL, _EXPLORER_URL, _PAYMASTER, _GAS_TOKEN,
// _USDC_TOKEN, _WETH_TOKEN, _UNISWAP_ROUTER, _AAVE_POOL (catalog defaults fill known gaps).
const catalog = require('./chain-catalog.json');

function parseEnabledChainIds(raw) {
    const ids = String(raw || '').split(',').map((part) => part.trim()).filter(Boolean).map(Number);
    for (const id of ids) {
        if (!Number.isSafeInteger(id) || !catalog.chains[String(id)]) {
            throw new Error(`ENABLED_CHAIN_IDS lists chain ${id}, which is not in chain-catalog.json`);
        }
    }
    return Array.from(new Set(ids));
}

function loadChains(env = process.env) {
    const enabled = parseEnabledChainIds(env.ENABLED_CHAIN_IDS);
    const requested = Number(env.DEFAULT_CHAIN_ID);
    const defaultChainId = enabled.includes(requested) ? requested : enabled[0];
    const chains = new Map();
    for (const chainId of enabled) {
        const entry = catalog.chains[String(chainId)];
        const read = (suffix) => String(env[`CHAIN_${chainId}_${suffix}`] || '').trim();
        chains.set(chainId, {
            chainId,
            name: entry.name,
            rpcUrl: read('RPC_URL') || entry.defaultRpcUrl,
            bundlerUrl: read('BUNDLER_URL'),
            explorerUrl: (read('EXPLORER_URL') || entry.explorerUrl).replace(/\/$/, ''),
            paymaster: read('PAYMASTER'),
            gasToken: read('GAS_TOKEN') || read('USDC_TOKEN') || entry.defaults.usdcToken || '',
            usdcToken: read('USDC_TOKEN') || entry.defaults.usdcToken || '',
            wethToken: read('WETH_TOKEN') || entry.defaults.wethToken || '',
            uniswapRouter: read('UNISWAP_ROUTER') || entry.defaults.uniswapRouter || '',
            uniswapQuoter: read('UNISWAP_QUOTER') || entry.defaults.uniswapQuoter || '',
            aavePool: read('AAVE_POOL') || entry.defaults.aavePool || '',
        });
    }
    return {
        enabledChainIds: enabled,
        defaultChainId,
        isEnabled: (chainId) => chains.has(Number(chainId)),
        get: (chainId) => chains.get(Number(chainId)) || null,
        describe: () => enabled.map((id) => `${catalog.chains[String(id)].name} (${id})`).join(', ') || 'none (set ENABLED_CHAIN_IDS)',
    };
}

module.exports = { loadChains, parseEnabledChainIds };

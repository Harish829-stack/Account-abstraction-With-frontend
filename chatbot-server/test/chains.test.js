const test = require('node:test');
const assert = require('node:assert/strict');
const { loadChains, parseEnabledChainIds } = require('../chains');

test('enabled chains and per-chain settings come only from env', () => {
    const chains = loadChains({
        ENABLED_CHAIN_IDS: '84532, 421614',
        DEFAULT_CHAIN_ID: '421614',
        CHAIN_84532_RPC_URL: 'https://rpc.example/base',
        CHAIN_84532_BUNDLER_URL: 'https://bundler.example/base',
        CHAIN_84532_PAYMASTER: '0x0000000000000000000000000000000000000002'
    });
    assert.deepEqual(chains.enabledChainIds, [84532, 421614]);
    assert.equal(chains.defaultChainId, 421614);
    assert.equal(chains.get(84532).rpcUrl, 'https://rpc.example/base');
    assert.equal(chains.get(84532).paymaster, '0x0000000000000000000000000000000000000002');
    assert.equal(chains.get(84532).usdcToken, '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
    assert.equal(chains.isEnabled(11155111), false);
});

test('default chain is the first enabled one and bad ids are rejected', () => {
    assert.equal(loadChains({ ENABLED_CHAIN_IDS: '84532' }).defaultChainId, 84532);
    assert.deepEqual(parseEnabledChainIds(''), []);
    assert.throws(() => parseEnabledChainIds('999999'), /not in chain-catalog/);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildChainConfigs, parseEnabledChainIds } = require('../../financial/config/chains');

test('chains come only from this service env', () => {
  const { configs, defaultChainId } = buildChainConfigs({
    ENABLED_CHAIN_IDS: '84532',
    CHAIN_84532_RPC_URL: 'https://rpc.example/base',
    CHAIN_84532_AAVE_POOL: '0x0000000000000000000000000000000000000003',
  });
  assert.equal(defaultChainId, 84532);
  assert.deepEqual(Object.keys(configs), ['84532']);
  assert.equal(configs[84532].rpcUrl, 'https://rpc.example/base');
  assert.equal(configs[84532].usdcAddress, '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
  assert.equal(configs[84532].aavePoolAddress, '0x0000000000000000000000000000000000000003');
  assert.equal(configs[84532].entryPointAddress, '0x0000000071727De22E5E9d8BAf0edAc6f37da032');
});

test('rejects unknown chain ids and enables nothing when unset', () => {
  assert.throws(() => parseEnabledChainIds('1234567'), /not in chain-catalog/);
  assert.deepEqual(buildChainConfigs({}).enabledChainIds, []);
});

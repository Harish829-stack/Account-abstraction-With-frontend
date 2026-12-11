'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const smartSessions = require('@aa/smart-sessions');
const { isBlockedSelector, isToolAllowed, isWithinSpendLimit } = require('../securityPolicy');

const toolCases = [
    ['native', 'transfer_eth', true],
    ['native', 'uniswap_swap', false],
    ['native', 'erc20_transfer', false],
    ['native', 'aave_supply', false],
    ['uniswap', 'uniswap_swap', true],
    ['uniswap', 'transfer_eth', false],
    ['uniswap', 'erc20_transfer', false],
    ['uniswap', 'aave_supply', false],
    ['erc20', 'erc20_transfer', true],
    ['erc20', 'aave_supply', true],
    ['erc20', 'transfer_eth', false],
    ['erc20', 'uniswap_swap', false],
    ['custom', 'call_contract', false],
    ['', 'transfer_eth', false],
    [undefined, 'transfer_eth', false],
    ['native', '', false],
    ['uniswap', 'call_contract', false],
    ['erc20', 'approve', false],
    ['erc20', 'transferOwnership', false],
    ['native', 'aave_withdraw', false]
];

for (const [scope, toolName, expected] of toolCases) {
    test(`tool policy: ${scope || 'missing'} -> ${toolName || 'missing'}`, () => {
        assert.equal(isToolAllowed(scope, toolName), expected);
    });
}

test('blocked selectors include approve and transferOwnership', () => {
    assert.equal(isBlockedSelector('0x095ea7b3' + '00'.repeat(64)), true);
    assert.equal(isBlockedSelector('0xf2fde38b' + '00'.repeat(32)), true);
    assert.equal(isBlockedSelector('0xa9059cbb' + '00'.repeat(64)), false);
});

test('spend limit is inclusive and uses bigint precision', () => {
    assert.equal(isWithinSpendLimit(1000000n, 1000000n), true);
    assert.equal(isWithinSpendLimit(1000001n, 1000000n), false);
});

test('agent nonce key routes to the SmartSessions module (Nexus 1.3.3 layout)', () => {
    const key = smartSessions.smartSessionsNonceKey();
    assert.equal(ethers.getAddress(ethers.toBeHex(key & ((1n << 160n) - 1n), 20)), smartSessions.ADDRESSES.SMART_SESSIONS);
    assert.equal((key >> 160n) & 0xffn, 0n); // validation mode byte = 0x00 (validate)
});

test('owner nonce key is 0 (default validator = K1MeeValidator)', () => {
    assert.equal(smartSessions.nexus.OWNER_NONCE_KEY, 0n);
});

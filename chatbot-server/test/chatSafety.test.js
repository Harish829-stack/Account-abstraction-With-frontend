'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const {
    createProviderCache, minOutAfterSlippage,
    parsePositiveAmount, parseRecipient, parseRepeat
} = require('../chatSafety');

const ACCOUNT = '0x00000000000000000000000000000000000000a1';
const OTHER = '0x00000000000000000000000000000000000000B2';

test('repeat must be a whole number 1..5 (no NaN, negative or huge values)', () => {
    assert.equal(parseRepeat(undefined), 1);
    assert.equal(parseRepeat('3'), 3);
    assert.equal(parseRepeat(5), 5);
    for (const bad of ['abc', '-3', '0', '6', '2.5', '1e9', 'NaN', {}]) assert.throws(() => parseRepeat(bad));
});

test('amounts must be positive, well-formed and within the agent maximum', () => {
    assert.equal(parsePositiveAmount('1.5', 6, '2'), 1_500_000n);
    for (const bad of ['0', '-1', '1e3', 'abc', '', '0x10', '3']) assert.throws(() => parsePositiveAmount(bad, 6, '2'));
    assert.throws(() => parsePositiveAmount(undefined, 18, '1'));
});

test('recipients must be real, non-zero and not the account itself', () => {
    assert.equal(parseRecipient(OTHER.toLowerCase(), ACCOUNT), ethers.getAddress(OTHER));
    for (const bad of ['0x12', ethers.ZeroAddress, ACCOUNT, ACCOUNT.toUpperCase().replace('0X', '0x'), undefined]) {
        assert.throws(() => parseRecipient(bad, ACCOUNT));
    }
});

test('slippage floor', () => {
    assert.equal(minOutAfterSlippage(1_000_000n, 100), 990_000n);
    assert.equal(minOutAfterSlippage(1_000_000n, 0), 1_000_000n);
    assert.equal(minOutAfterSlippage(1_000_000n, 99_999), 500_000n); // capped at 50%
});

test('one provider per RPC URL, and only http(s)', () => {
    const providerFor = createProviderCache();
    assert.equal(providerFor('http://127.0.0.1:1', 1), providerFor('http://127.0.0.1:1', 1));
    assert.throws(() => providerFor('wss://example', 1));
});

test('requireGrantedRecipient accepts only approved recipients (case-insensitive)', () => {
    const { requireGrantedRecipient } = require('../chatSafety');
    const alice = '0x000000000000000000000000000000000000A11C';
    assert.equal(requireGrantedRecipient(alice, [alice.toLowerCase()]), alice);
    assert.throws(() => requireGrantedRecipient(alice, ['0x0000000000000000000000000000000000000B0B']), /not on this assistant's approved list/);
    assert.throws(() => requireGrantedRecipient(alice, []), /no approved recipients/);
    assert.throws(() => requireGrantedRecipient(alice, undefined), /no approved recipients/);
});

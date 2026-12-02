'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const {
    createIdempotencyStore, createKeyedLock, createProviderCache, minOutAfterSlippage,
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

test('keyed lock serialises work per account but not across accounts', async () => {
    const lock = createKeyedLock();
    const order = [];
    const slow = (key, label, ms) => lock(key, async () => { order.push(`${label}:start`); await new Promise((r) => setTimeout(r, ms)); order.push(`${label}:end`); });
    await Promise.all([slow('a', 'a1', 30), slow('a', 'a2', 1), slow('b', 'b1', 1)]);
    assert.ok(order.indexOf('a1:end') < order.indexOf('a2:start'));
    assert.ok(order.indexOf('b1:start') < order.indexOf('a1:end'));
});

test('a failing job releases the lock', async () => {
    const lock = createKeyedLock();
    await assert.rejects(lock('a', async () => { throw new Error('boom'); }));
    assert.equal(await lock('a', async () => 'ok'), 'ok');
});

test('idempotency store returns the first result and expires', async () => {
    const store = createIdempotencyStore(20);
    store.set('k', { status: 200, body: { ok: 1 } });
    assert.deepEqual(store.get('k'), { status: 200, body: { ok: 1 } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.get('k'), undefined);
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

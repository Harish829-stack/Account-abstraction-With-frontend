'use strict';
// Runs against memory always, and against Redis too when TEST_REDIS_URL is set (CI service / local redis-server).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryStore, createRedisStore, createLock, createIdempotency, LockBusyError } = require('../kvStore');
const { createPendingActions } = require('../pendingActions');

const stores = [['memory', () => createMemoryStore()]];
if (process.env.TEST_REDIS_URL) stores.push(['redis', () => createRedisStore(process.env.TEST_REDIS_URL, { prefix: `test:${process.pid}:${Date.now()}:` })]);

for (const [name, make] of stores) {
    test(`${name}: lock serialises one key, not others, and survives a failing holder`, async () => {
        const store = make();
        try {
            const lock = createLock(store, { ttlMs: 2000, waitMs: 3000, pollMs: 10 });
            const order = [];
            const slow = (key, label, ms) => lock(key, async () => { order.push(`${label}:start`); await new Promise((r) => setTimeout(r, ms)); order.push(`${label}:end`); });
            await Promise.all([slow('a', 'a1', 80), slow('a', 'a2', 1), slow('b', 'b1', 1)]);
            assert.ok(order.indexOf('a1:end') < order.indexOf('a2:start') || order.indexOf('a2:end') < order.indexOf('a1:start'), order.join(','));
            assert.ok(order.indexOf('b1:start') < order.indexOf('a1:end') || order.indexOf('b1:start') < order.indexOf('a2:end'));
            await assert.rejects(lock('a', async () => { throw new Error('boom'); }));
            assert.equal(await lock('a', async () => 'ok'), 'ok');
        } finally { await store.close(); }
    });

    test(`${name}: a busy key fails fast with ACCOUNT_BUSY, heartbeat keeps a long holder`, async () => {
        const store = make();
        try {
            const lock = createLock(store, { ttlMs: 300, waitMs: 100, pollMs: 10 });
            let release;
            const holder = lock('acct', () => new Promise((r) => { release = r; }));
            await new Promise((r) => setTimeout(r, 20));
            await assert.rejects(lock('acct', async () => 'never'), LockBusyError);
            // Past the TTL the heartbeat must still hold the lock for the running holder.
            await new Promise((r) => setTimeout(r, 450));
            await assert.rejects(lock('acct', async () => 'never'), LockBusyError);
            release('done');
            assert.equal(await holder, 'done');
            assert.equal(await lock('acct', async () => 'next'), 'next');
        } finally { await store.close(); }
    });

    test(`${name}: idempotency returns the first result, reports in-progress, forgets 5xx`, async () => {
        const store = make();
        try {
            const idem = createIdempotency(store, 2000);
            assert.deepEqual(await idem.begin('k1'), { fresh: true });
            assert.deepEqual(await idem.begin('k1'), { inProgress: true });
            await idem.finish('k1', 200, { ok: 1 });
            assert.deepEqual(await idem.begin('k1'), { done: { status: 200, body: { ok: 1 } } });
            assert.deepEqual(await idem.begin('k2'), { fresh: true });
            await idem.finish('k2', 502, { error: 'x' });
            assert.deepEqual(await idem.begin('k2'), { fresh: true }, '5xx can be retried');
            await idem.abandon('k2');
            assert.deepEqual(await idem.begin('k2'), { fresh: true });
        } finally { await store.close(); }
    });

    test(`${name}: pending actions claim once, restore keeps expiry, sets work`, async () => {
        const store = make();
        try {
            const pending = createPendingActions(store, 5000);
            const owner = { userAddress: '0x00000000000000000000000000000000000000a1', smartAccountAddress: '0x00000000000000000000000000000000000000b2', chainId: 1 };
            const { id } = await pending.create({ ...owner, callData: '0x' });
            const first = await pending.claim(id, owner);
            assert.ok(first.action);
            assert.equal((await pending.claim(id, owner)).error, 'NOT_FOUND');
            await pending.restore(first.action);
            assert.ok((await pending.claim(id, owner)).action, 'restored once');
            await store.sadd('s', 'x');
            assert.equal(await store.sismember('s', 'x'), true);
            assert.equal(await store.sismember('s', 'y'), false);
        } finally { await store.close(); }
    });
}

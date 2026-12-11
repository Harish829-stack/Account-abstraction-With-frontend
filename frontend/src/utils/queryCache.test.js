import test from 'node:test';
import assert from 'node:assert/strict';
import { invalidateAfterWrite, invalidateForPush, cachedQuery, clearQueries, invalidateQueries, isFresh, peekQuery, queryKey, subscribeQueryInvalidation } from './queryCache.js';

function counter(value = 'v') {
  let calls = 0;
  return { fetch: async () => `${value}${++calls}`, get calls() { return calls; } };
}

test('a fresh entry is served without a second request', async () => {
  clearQueries();
  const c = counter();
  let t = 1000;
  const now = () => t;
  assert.equal(await cachedQuery('a', c.fetch, { ttlMs: 5000, now }), 'v1');
  t += 4000;
  assert.equal(await cachedQuery('a', c.fetch, { ttlMs: 5000, now }), 'v1');
  assert.equal(c.calls, 1);
  t += 1500;
  assert.equal(await cachedQuery('a', c.fetch, { ttlMs: 5000, now }), 'v2');
  assert.equal(c.calls, 2);
});

test('concurrent callers share one request', async () => {
  clearQueries();
  let calls = 0;
  const fetcher = async () => { calls += 1; await new Promise((r) => setTimeout(r, 10)); return 'x'; };
  const out = await Promise.all([cachedQuery('b', fetcher), cachedQuery('b', fetcher), cachedQuery('b', fetcher)]);
  assert.deepEqual(out, ['x', 'x', 'x']);
  assert.equal(calls, 1);
});

test('invalidation by prefix forces one reload and keeps stale data readable', async () => {
  clearQueries();
  const c = counter();
  await cachedQuery(queryKey('overview', 1, '0xAB'), c.fetch);
  await cachedQuery(queryKey('market', 1), c.fetch);
  const seen = [];
  const off = subscribeQueryInvalidation((keys) => seen.push(...keys));
  assert.equal(invalidateQueries('overview|'), 1);
  off();
  assert.deepEqual(seen, ['overview|1|0xab']);
  assert.equal(peekQuery('overview|1|0xab'), 'v1');
  assert.equal(isFresh('overview|1|0xab'), false);
  assert.equal(isFresh('market|1'), true);
  assert.equal(await cachedQuery('overview|1|0xab', c.fetch), 'v3');
});

test('an answer that was running when an invalidation arrived is not marked fresh', async () => {
  clearQueries();
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const fetcher = async () => { calls += 1; const n = calls; await gate; return `r${n}`; };
  const first = cachedQuery('c', fetcher);
  invalidateQueries('c');
  const second = cachedQuery('c', fetcher); // starts a new request: the running one predates the invalidation
  release();
  assert.equal(await first, 'r1');
  assert.equal(await second, 'r2');
  assert.equal(calls, 2);
  assert.equal(peekQuery('c'), 'r2');
});

test('a failed request keeps old data and is not cached', async () => {
  clearQueries();
  await cachedQuery('d', async () => 'good');
  invalidateQueries('d');
  await assert.rejects(cachedQuery('d', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(peekQuery('d'), 'good');
  assert.equal(await cachedQuery('d', async () => 'again'), 'again');
});

test('a forced read inside the minimum interval is served from cache', async () => {
  clearQueries();
  const c = counter();
  let t = 0;
  const now = () => t;
  await cachedQuery('e', c.fetch, { now });
  t += 500;
  assert.equal(await cachedQuery('e', c.fetch, { force: true, now }), 'v1');
  t += 2000;
  assert.equal(await cachedQuery('e', c.fetch, { force: true, now }), 'v2');
  // an invalidation always wins over the minimum interval
  invalidateQueries('e');
  assert.equal(await cachedQuery('e', c.fetch, { force: true, now }), 'v3');
});

test('a push invalidates only that account and chain, and market data per chain', async () => {
  clearQueries();
  const c = counter();
  const A = '0xaa';
  const B = '0xbb';
  for (const k of [queryKey('overview', 1, A), queryKey('overview', 1, B), queryKey('overview', 2, A), queryKey('market', 1), queryKey('agents', 1, A), queryKey('history', 1, A)]) {
    await cachedQuery(k, c.fetch);
  }
  assert.equal(invalidateForPush({ chainId: 1, smartAccountAddress: '0xAA', scopes: ['account'] }), 2); // overview + history of A on chain 1
  assert.equal(isFresh(queryKey('overview', 1, B)), true);
  assert.equal(isFresh(queryKey('overview', 2, A)), true);
  assert.equal(isFresh(queryKey('agents', 1, A)), true);
  assert.equal(invalidateForPush({ chainId: 1, smartAccountAddress: '0xAA', scopes: ['market'] }) >= 1, true);
  assert.equal(isFresh(queryKey('market', 1)), false);
  assert.equal(invalidateForPush({ chainId: 1, smartAccountAddress: '0xAA', scopes: ['agents'] }), 1);
});

test('writes invalidate account reads but not market data, and chat messages invalidate nothing', async () => {
  clearQueries();
  const c = counter();
  await cachedQuery(queryKey('agents', 1, '0xaa'), c.fetch);
  await cachedQuery(queryKey('market', 1), c.fetch);
  assert.equal(invalidateAfterWrite('GET', 'http://x/accounts/1'), 0);
  assert.equal(invalidateAfterWrite('POST', 'http://x/api/chat'), 0);
  assert.equal(invalidateAfterWrite('POST', 'http://x/api/agent/generate'), 1);
  assert.equal(isFresh(queryKey('market', 1)), true);
});

test('a push also refreshes cached chain state, owner balances and paymaster state', async () => {
  clearQueries();
  const c = counter();
  for (const k of [queryKey('chainstate', 1, '0xaa'), queryKey('owner', 1, '0xee'), queryKey('pmstate', 1), queryKey('fees', 1)]) await cachedQuery(k, c.fetch);
  invalidateForPush({ chainId: 1, smartAccountAddress: '0xaa', scopes: ['account'] });
  assert.equal(isFresh(queryKey('chainstate', 1, '0xaa')), false);
  assert.equal(isFresh(queryKey('pmstate', 1)), false);
  assert.equal(isFresh(queryKey('fees', 1)), true); // fee data is time based, not event based
});

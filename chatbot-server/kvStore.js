'use strict';
/**
 * Shared state for the agent service: pending confirmations, paid-recipient sets, idempotency records and the
 * per-account execution lock. Redis when REDIS_URL is set (required for more than one replica or restarts),
 * memory otherwise. Both stores have the same async interface.
 */
const crypto = require('crypto');

function createMemoryStore({ max = 20_000 } = {}) {
    const values = new Map();
    const sets = new Map();
    const alive = (entry) => entry && (entry.expiresAt === 0 || entry.expiresAt > Date.now());
    const prune = (map) => { if (map.size >= max) map.delete(map.keys().next().value); };
    const put = (key, value, ttlMs) => { prune(values); values.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : 0 }); };
    return {
        kind: 'memory',
        async get(key) { const e = values.get(key); if (!alive(e)) { values.delete(key); return undefined; } return e.value; },
        async set(key, value, ttlMs = 0) { put(key, value, ttlMs); },
        /** Sets only when absent. Returns true when this call created the key. */
        async setIfAbsent(key, value, ttlMs = 0) { if (alive(values.get(key))) return false; put(key, value, ttlMs); return true; },
        async del(key) { values.delete(key); },
        /** Atomic get-and-delete: a pending action can be claimed once. */
        async take(key) { const e = values.get(key); values.delete(key); return alive(e) ? e.value : undefined; },
        /** Extends a TTL only while `value` is still the stored value (lock heartbeat). */
        async extendIfValue(key, value, ttlMs) { const e = values.get(key); if (!alive(e) || e.value !== value) return false; e.expiresAt = Date.now() + ttlMs; return true; },
        /** Deletes only while `value` is still the stored value (lock release). */
        async delIfValue(key, value) { const e = values.get(key); if (!alive(e) || e.value !== value) return false; values.delete(key); return true; },
        async sadd(key, member) { prune(sets); if (!sets.has(key)) sets.set(key, new Set()); sets.get(key).add(member); },
        async sismember(key, member) { return Boolean(sets.get(key)?.has(member)); },
        async close() {}
    };
}

const EXTEND_IF_VALUE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const DEL_IF_VALUE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const TAKE = "local v = redis.call('get', KEYS[1]); if v then redis.call('del', KEYS[1]) end; return v";

/** Redis-backed store (ioredis). Keys are namespaced with `prefix`. */
function createRedisStore(url, { prefix = 'agent:', client } = {}) {
    // Loaded lazily so single-process setups do not need the dependency.
    const Redis = require('ioredis');
    const redis = client || new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: true, lazyConnect: false });
    redis.on?.('error', (error) => console.error('[kv] Redis error:', error.message));
    const k = (key) => prefix + key;
    return {
        kind: 'redis',
        redis,
        async get(key) { const v = await redis.get(k(key)); return v === null ? undefined : v; },
        async set(key, value, ttlMs = 0) { ttlMs ? await redis.set(k(key), value, 'PX', ttlMs) : await redis.set(k(key), value); },
        async setIfAbsent(key, value, ttlMs = 0) {
            const r = ttlMs ? await redis.set(k(key), value, 'PX', ttlMs, 'NX') : await redis.set(k(key), value, 'NX');
            return r === 'OK';
        },
        async del(key) { await redis.del(k(key)); },
        async take(key) { const v = await redis.eval(TAKE, 1, k(key)); return v === null ? undefined : v; },
        async extendIfValue(key, value, ttlMs) { return (await redis.eval(EXTEND_IF_VALUE, 1, k(key), value, String(ttlMs))) === 1; },
        async delIfValue(key, value) { return (await redis.eval(DEL_IF_VALUE, 1, k(key), value)) === 1; },
        async sadd(key, member) { await redis.sadd(k(key), member); },
        async sismember(key, member) { return (await redis.sismember(k(key), member)) === 1; },
        async close() { await redis.quit().catch(() => redis.disconnect()); }
    };
}

/** Redis when REDIS_URL is set; memory otherwise (warns in production, where several replicas would not share it). */
function createStore(env = process.env) {
    if (env.REDIS_URL) return createRedisStore(env.REDIS_URL, { prefix: env.AGENT_KV_PREFIX || 'agent:' });
    if (env.NODE_ENV === 'production') {
        console.warn('[kv] REDIS_URL is not set: pending confirmations, idempotency and account locks are per-process only.');
    }
    return createMemoryStore();
}

class LockBusyError extends Error {
    constructor() { super('Another action for this account is still running. Please wait for it to finish.'); this.code = 'ACCOUNT_BUSY'; }
}

/**
 * Per-key mutual exclusion across processes (SET NX PX + token; heartbeat extends the TTL while the holder runs;
 * release only deletes the holder's own token). A crashed holder's lock expires after ttlMs.
 */
function createLock(store, { ttlMs = 30_000, waitMs = 15_000, pollMs = 150 } = {}) {
    return async function withLock(key, fn) {
        const lockKey = `lock:${key}`;
        const token = crypto.randomBytes(16).toString('hex');
        const deadline = Date.now() + waitMs;
        while (!(await store.setIfAbsent(lockKey, token, ttlMs))) {
            if (Date.now() >= deadline) throw new LockBusyError();
            await new Promise((r) => setTimeout(r, pollMs + Math.floor(Math.random() * pollMs)));
        }
        const heartbeat = setInterval(() => { store.extendIfValue(lockKey, token, ttlMs).catch(() => {}); }, Math.max(50, Math.floor(ttlMs / 3)));
        heartbeat.unref?.();
        try {
            return await fn();
        } finally {
            clearInterval(heartbeat);
            await store.delIfValue(lockKey, token).catch(() => {});
        }
    };
}

/**
 * Idempotency-Key handling: the first request claims the key, a concurrent duplicate gets "in progress", a retry
 * after completion gets the stored response. 5xx results are not stored, so the client may retry them.
 */
function createIdempotency(store, ttlMs = 10 * 60_000) {
    const key = (k) => `idem:${k}`;
    return {
        async begin(k) {
            if (await store.setIfAbsent(key(k), JSON.stringify({ state: 'pending' }), ttlMs)) return { fresh: true };
            const raw = await store.get(key(k));
            if (!raw) return this.begin(k);
            const record = JSON.parse(raw);
            return record.state === 'done' ? { done: { status: record.status, body: record.body } } : { inProgress: true };
        },
        async finish(k, status, body) {
            if (status >= 500) return store.del(key(k));
            return store.set(key(k), JSON.stringify({ state: 'done', status, body }), ttlMs);
        },
        async abandon(k) { return store.del(key(k)); }
    };
}

module.exports = { createMemoryStore, createRedisStore, createStore, createLock, createIdempotency, LockBusyError };

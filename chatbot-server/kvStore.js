'use strict';
/**
 * Small async key-value store with TTLs, sets and an atomic take(). Memory-backed here; a Redis-backed store with the
 * same interface is used when REDIS_URL is set (see createStore in this file once Redis support is wired).
 */
function createMemoryStore({ max = 20_000 } = {}) {
    const values = new Map();
    const sets = new Map();
    const alive = (entry) => entry && (entry.expiresAt === 0 || entry.expiresAt > Date.now());
    const prune = (map) => { if (map.size >= max) map.delete(map.keys().next().value); };
    return {
        kind: 'memory',
        async get(key) { const e = values.get(key); if (!alive(e)) { values.delete(key); return undefined; } return e.value; },
        async set(key, value, ttlMs = 0) { prune(values); values.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : 0 }); },
        /** Sets only when absent. Returns true when this call created the key. */
        async setIfAbsent(key, value, ttlMs = 0) {
            if (alive(values.get(key))) return false;
            prune(values); values.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : 0 }); return true;
        },
        async del(key) { values.delete(key); },
        /** Atomic get-and-delete: a pending action can be claimed once. */
        async take(key) { const e = values.get(key); values.delete(key); return alive(e) ? e.value : undefined; },
        async sadd(key, member) { prune(sets); if (!sets.has(key)) sets.set(key, new Set()); sets.get(key).add(member); },
        async sismember(key, member) { return Boolean(sets.get(key)?.has(member)); },
        async close() {}
    };
}

module.exports = { createMemoryStore };

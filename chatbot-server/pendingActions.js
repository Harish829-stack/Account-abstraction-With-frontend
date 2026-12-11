'use strict';
/**
 * Actions waiting for the user's confirmation. Single use (claimed with take()), bound to the signed-in wallet,
 * account, chain and agent, and short-lived. What runs on confirm is the stored calldata, not a new model answer.
 */
const crypto = require('crypto');

const TTL_MS = Number(process.env.PENDING_ACTION_TTL_SECONDS || 300) * 1000;

function createPendingActions(store, ttlMs = TTL_MS) {
    const key = (id) => `pending-action:${id}`;
    return {
        ttlMs,
        async create(action) {
            const id = crypto.randomBytes(16).toString('hex');
            const expiresAt = Date.now() + ttlMs;
            await store.set(key(id), JSON.stringify({ ...action, id, expiresAt }), ttlMs);
            return { id, expiresAt };
        },
        /** Claims the action for exactly one caller; checks it belongs to them. */
        async claim(id, { userAddress, smartAccountAddress, chainId }) {
            if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return { error: 'NOT_FOUND' };
            const raw = await store.take(key(id));
            if (!raw) return { error: 'NOT_FOUND' };
            const action = JSON.parse(raw);
            if (action.expiresAt <= Date.now()) return { error: 'EXPIRED' };
            if (action.userAddress !== String(userAddress).toLowerCase()
                || action.smartAccountAddress !== String(smartAccountAddress).toLowerCase()
                || action.chainId !== Number(chainId)) {
                // Not theirs: put it back untouched so the owner can still use it.
                await store.set(key(id), raw, Math.max(1, action.expiresAt - Date.now()));
                return { error: 'FORBIDDEN' };
            }
            return { action };
        },
        /** Puts a claimed action back (e.g. the account was busy and nothing was sent), keeping its original expiry. */
        async restore(action) {
            const remaining = action.expiresAt - Date.now();
            if (remaining > 0) await store.set(key(action.id), JSON.stringify(action), remaining);
        },
        async cancel(id, owner) {
            const result = await this.claim(id, owner);
            return result.error ? result : { cancelled: true };
        }
    };
}

module.exports = { createPendingActions };

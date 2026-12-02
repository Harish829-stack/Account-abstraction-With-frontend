'use strict';
/**
 * Small, testable guards for the chat execution path. Everything the model returns is untrusted input.
 */
const { ethers } = require('ethers');

const MAX_REPEAT = 5;
const MAX_MESSAGE_CHARS = 2000;

/** "repeat" from the model: an integer 1..5. Anything else ("abc", "-3", 2.5, "1e9") is rejected. */
function parseRepeat(value) {
    if (value === undefined || value === null || value === '') return 1;
    const text = String(value).trim();
    if (!/^\d{1,2}$/.test(text)) throw new Error('repeat must be a whole number between 1 and 5');
    const n = Number(text);
    if (n < 1 || n > MAX_REPEAT) throw new Error('repeat must be a whole number between 1 and 5');
    return n;
}

/** Positive amount in base units, within the agent's per-transaction maximum. */
function parsePositiveAmount(value, decimals, maxAmount) {
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error('amount is required');
    const text = String(value).trim();
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Error('amount must be a positive number like "0.5"');
    const amount = ethers.parseUnits(text, decimals);
    if (amount <= 0n) throw new Error('amount must be greater than zero');
    if (amount > ethers.parseUnits(String(maxAmount || '0'), decimals)) throw new Error('amount exceeds max allowed');
    return amount;
}

/** A recipient the model produced: a real, non-zero address that is not the smart account itself. */
function parseRecipient(value, smartAccountAddress) {
    if (typeof value !== 'string' || !ethers.isAddress(value)) throw new Error('recipient must be a valid address');
    const address = ethers.getAddress(value);
    if (address === ethers.ZeroAddress) throw new Error('recipient must not be the zero address');
    if (address.toLowerCase() === String(smartAccountAddress).toLowerCase()) throw new Error('recipient must not be the account itself');
    return address;
}

/**
 * The recipient must be one the owner granted when enabling the session (the same list is enforced on-chain and by
 * the signing service). Checking here gives the user a clear answer instead of a signing refusal.
 */
function requireGrantedRecipient(address, granted) {
    const list = Array.isArray(granted) ? granted : [];
    if (list.length === 0) throw new Error('this assistant has no approved recipients for transfers; create one with the recipients you want to pay');
    if (!list.some((r) => typeof r === 'string' && r.toLowerCase() === String(address).toLowerCase())) {
        throw new Error('that recipient is not on this assistant\'s approved list');
    }
    return address;
}

/** Minimum acceptable output after slippage, in basis points (100 = 1%). */
function minOutAfterSlippage(expectedOut, slippageBps) {
    const bps = BigInt(Math.max(0, Math.min(5000, Math.floor(Number(slippageBps)))));
    return (expectedOut * (10000n - bps)) / 10000n;
}

/**
 * Serialises work per key (one smart account): two concurrent chats for the same account would otherwise read the
 * same EntryPoint nonce and one operation would fail or replace the other.
 */
function createKeyedLock() {
    const tails = new Map();
    return async function withLock(key, fn) {
        const previous = tails.get(key) || Promise.resolve();
        let release;
        const current = new Promise((resolve) => { release = resolve; });
        const tail = previous.then(() => current);
        tails.set(key, tail);
        await previous;
        try {
            return await fn();
        } finally {
            release();
            if (tails.get(key) === tail) tails.delete(key);
        }
    };
}

/**
 * Short-lived memory of results by Idempotency-Key, so a retried request (network blip, double click) returns the
 * first result instead of sending the transaction again. Keys are scoped to the caller.
 */
function createIdempotencyStore(ttlMs = 10 * 60_000, max = 5000) {
    const entries = new Map();
    return {
        get(key) {
            const hit = entries.get(key);
            if (!hit) return undefined;
            if (hit.expiresAt < Date.now()) { entries.delete(key); return undefined; }
            return hit.value;
        },
        set(key, value) {
            if (entries.size >= max) entries.delete(entries.keys().next().value);
            entries.set(key, { value, expiresAt: Date.now() + ttlMs });
        },
        delete(key) {
            entries.delete(key);
        }
    };
}

/** One JSON-RPC provider per URL (static network: no chain-id round trip per call, no leaked WebSocket per request). */
function createProviderCache() {
    const providers = new Map();
    return function providerFor(rpcUrl, chainId) {
        const key = `${chainId}|${rpcUrl}`;
        let provider = providers.get(key);
        if (!provider) {
            if (!/^https?:\/\//i.test(rpcUrl)) throw new Error('RPC URL must be http(s)');
            provider = new ethers.JsonRpcProvider(rpcUrl, Number(chainId), { staticNetwork: true });
            providers.set(key, provider);
        }
        return provider;
    };
}

module.exports = {
    MAX_MESSAGE_CHARS,
    MAX_REPEAT,
    createIdempotencyStore,
    createKeyedLock,
    createProviderCache,
    minOutAfterSlippage,
    parsePositiveAmount,
    parseRecipient,
    requireGrantedRecipient,
    parseRepeat
};

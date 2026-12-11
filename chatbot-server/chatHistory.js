'use strict';
/**
 * Server-side chat memory for the assistant.
 *
 * Why it lives here (not in the browser, not in Postgres):
 *  - Clearing browser storage / switching device must not lose the conversation: the UI re-reads it via GET.
 *  - It is conversation context only. It is never a source of truth for balances, policies or approvals; those
 *    always come from the backend/DB. Old assistant turns are marked "may be outdated" before the model sees them.
 *  - It expires on its own: 1h idle (sliding on write) and an 8h absolute cap, so a long-lived key cannot pile up.
 *
 * Stored per (signed-in wallet, chain, smart account, assistant). The key is built only from verified values, never from
 * free-form request fields, so one wallet can never read or poison another wallet's history.
 * Only plain text is kept: no tool calls, call data, signatures or model "system" content.
 */

const IDLE_MS = 60 * 60 * 1000;
const ABSOLUTE_MS = 8 * 60 * 60 * 1000;
const STALE_AFTER_MS = 5 * 60 * 1000;
const MAX_TURNS = 20;
const MAX_CHARS = 2000;
const OUTDATED_PREFIX = '[earlier answer, may be outdated] ';

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function cleanText(value, maxChars = MAX_CHARS) {
    if (typeof value !== 'string') return '';
    return value.replace(CONTROL, '').trim().slice(0, maxChars);
}

function createChatHistory(kv, options = {}) {
    const idleMs = options.idleMs ?? IDLE_MS;
    const absoluteMs = options.absoluteMs ?? ABSOLUTE_MS;
    const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
    const maxTurns = options.maxTurns ?? MAX_TURNS;
    const maxChars = options.maxChars ?? MAX_CHARS;
    const now = options.now || (() => Date.now());

    const keyFor = ({ owner, chainId, account, agent }) => {
        const o = String(owner || '').toLowerCase();
        const a = String(account || '').toLowerCase();
        const g = String(agent || '').toLowerCase();
        const c = Number(chainId);
        const addr = /^0x[0-9a-f]{40}$/;
        // The conversation is keyed by an agent address, or by "g-<groupId>" when the assistant has several permissions.
        const agentOk = addr.test(g) || /^g-[a-z0-9-]{8,64}$/.test(g);
        if (!addr.test(o) || !addr.test(a) || !agentOk || !Number.isSafeInteger(c) || c <= 0) return null;
        // One conversation per assistant: different assistants have different permissions and context.
        return `chat:${c}:${a}:${g}:${o}`;
    };

    async function readRecord(key) {
        let raw;
        try { raw = await kv.get(key); } catch { return null; }
        if (!raw) return null;
        let record;
        try { record = JSON.parse(raw); } catch { await kv.del(key).catch(() => {}); return null; }
        if (!record || !Array.isArray(record.turns) || typeof record.createdAt !== 'number') { await kv.del(key).catch(() => {}); return null; }
        if (now() - record.createdAt > absoluteMs) { await kv.del(key).catch(() => {}); return null; }
        return record;
    }

    async function writeRecord(key, record) {
        const remainingAbsolute = absoluteMs - (now() - record.createdAt);
        const ttl = Math.max(1000, Math.min(idleMs, remainingAbsolute));
        await kv.set(key, JSON.stringify(record), ttl);
    }

    const isStale = (record, index, turn) => index < (record.staleBefore || 0) || now() - turn.at > staleAfterMs;

    return {
        keyFor,

        /** Turns for the UI (oldest first), with an `outdated` flag on assistant answers. */
        async list(ctx) {
            const key = keyFor(ctx);
            if (!key) return [];
            const record = await readRecord(key);
            if (!record) return [];
            return record.turns.map((t, i) => ({
                role: t.r === 'u' ? 'user' : 'assistant', text: t.t, at: t.at,
                ...(t.r === 'a' ? { outdated: isStale(record, i, t) } : {})
            }));
        },

        /** Messages to put between the system prompt and the new user message. Older answers are labelled. */
        async promptMessages(ctx) {
            const key = keyFor(ctx);
            if (!key) return [];
            const record = await readRecord(key);
            if (!record) return [];
            return record.turns.map((t, i) => ({
                role: t.r === 'u' ? 'user' : 'assistant',
                content: t.r === 'a' && isStale(record, i, t) ? OUTDATED_PREFIX + t.t : t.t
            }));
        },

        /** Adds one exchange. Never throws: losing history must not fail a chat request. */
        async append(ctx, userText, assistantText) {
            try {
                const key = keyFor(ctx);
                const u = cleanText(userText, maxChars);
                const a = cleanText(assistantText, maxChars);
                if (!key || !u || !a) return false;
                const at = now();
                const record = (await readRecord(key)) || { v: 1, createdAt: at, staleBefore: 0, turns: [] };
                record.turns.push({ r: 'u', t: u, at }, { r: 'a', t: a, at });
                if (record.turns.length > maxTurns) {
                    const drop = record.turns.length - maxTurns;
                    record.turns = record.turns.slice(drop);
                    record.staleBefore = Math.max(0, (record.staleBefore || 0) - drop);
                }
                await writeRecord(key, record);
                return true;
            } catch { return false; }
        },

        /** After money moved or settings changed: every answer given so far is now "may be outdated". */
        async markStale(ctx) {
            try {
                const key = keyFor(ctx);
                const record = key && await readRecord(key);
                if (!record) return false;
                record.staleBefore = record.turns.length;
                await writeRecord(key, record);
                return true;
            } catch { return false; }
        },

        /** Logout, new chat, assistant revoked/paused: drop the conversation. */
        async clear(ctx) {
            try { const key = keyFor(ctx); if (key) await kv.del(key); return Boolean(key); } catch { return false; }
        }
    };
}

module.exports = { createChatHistory, cleanText, OUTDATED_PREFIX, IDLE_MS, ABSOLUTE_MS, MAX_TURNS, MAX_CHARS };

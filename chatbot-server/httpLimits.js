'use strict';
/**
 * Startup configuration check and shared rate limits for the agent service.
 *
 * - validateStartupEnv: settings that otherwise fail on the first chat. NODE_ENV=production stops the process on any
 *   problem; elsewhere problems are only logged. Variable names are reported, never values.
 * - createWindowLimiter: fixed-window counter in Redis (shared by every replica) when the store is Redis, per-process
 *   otherwise, and per-process as a fallback if Redis fails (fail open: a Redis blip must not stop all chats).
 * - createRequestRateLimit: per-client middleware, on by default (RATE_LIMIT_MAX per RATE_LIMIT_WINDOW_MS, default
 *   120 per 60 s); RATE_LIMIT_MAX=0 turns it off. Health probes are exempt.
 */
const crypto = require('crypto');

function bareOrigin(value, allowHttp) {
    try {
        const url = new URL(value);
        const schemeOk = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
        return schemeOk && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
            && !value.trim().endsWith('/');
    } catch {
        return false;
    }
}

function validateStartupEnv(env = process.env) {
    const production = env.NODE_ENV === 'production';
    const problems = [];
    const add = (name, problem) => problems.push({ name, problem });
    const value = (name) => (env[name] || '').trim();

    if (production) {
        // Pending confirmations, idempotency records and account locks must be shared across replicas and restarts.
        if (!value('REDIS_URL')) add('REDIS_URL', 'is required in production');
        else if (!/^rediss?:\/\//.test(value('REDIS_URL'))) add('REDIS_URL', 'must be a redis:// or rediss:// URL');
        if (!value('DATABASE_URL')) add('DATABASE_URL', 'is required in production (financial assistant tables)');
        if (!value('GROQ_API_KEY')) add('GROQ_API_KEY', 'is required in production');
    }

    const backend = value('AGENT_STORE_API_URL') || value('CONFIG_API_URL');
    if (!backend) add('AGENT_STORE_API_URL', 'is required (the backend that authorizes sessions and signs)');
    else if (!/^https?:\/\/[^\s]+$/.test(backend)) add('AGENT_STORE_API_URL', 'must be an http(s) URL');

    const token = value('SIGNING_SERVICE_TOKEN');
    if (!token) add('SIGNING_SERVICE_TOKEN', 'is required');
    else if (Buffer.byteLength(token) < 32) add('SIGNING_SERVICE_TOKEN', 'must be at least 32 bytes');

    const origins = (value('CHATBOT_CORS_ORIGINS') || value('CORS_ORIGINS')).split(',').map((v) => v.trim()).filter(Boolean);
    if (production && origins.length === 0) add('CHATBOT_CORS_ORIGINS', 'is required in production');
    if (origins.some((origin) => origin === '*' || !bareOrigin(origin, !production))) {
        add('CHATBOT_CORS_ORIGINS', production ? 'every entry must be a bare https origin (no *, path or trailing slash)' : 'every entry must be a bare origin');
    }

    for (const name of ['RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS', 'CHAT_RATE_LIMIT_PER_MINUTE']) {
        const raw = env[name];
        if (raw !== undefined && raw !== '' && !(Number.isInteger(Number(raw)) && Number(raw) >= 0)) add(name, 'must be a non-negative integer');
    }
    return problems;
}

/** Throws in production when the configuration is invalid; warns otherwise. */
function assertStartupEnv(env = process.env, log = console) {
    const problems = validateStartupEnv(env);
    if (problems.length === 0) return problems;
    const lines = problems.map((p) => `  - ${p.name} ${p.problem}`).join('\n');
    if (env.NODE_ENV === 'production') {
        log.error(`Invalid configuration, refusing to start:\n${lines}`);
        throw new Error(`Invalid configuration: ${problems.map((p) => p.name).join(', ')}`);
    }
    log.warn(`Configuration problems (ignored outside production):\n${lines}`);
    return problems;
}

const WINDOW_SCRIPT = "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end; "
    + "return { n, redis.call('PTTL', KEYS[1]) }";

/** hit(key) -> { allowed, count, limit, resetMs }. */
function createWindowLimiter(store, { limit, windowMs, prefix }) {
    const local = new Map();
    const sweep = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of local) if (entry.resetAt <= now) local.delete(key);
    }, Math.max(windowMs, 10_000));
    sweep.unref?.();
    let warned = 0;

    const localHit = (key) => {
        const now = Date.now();
        const current = local.get(key);
        const bucket = current && current.resetAt > now ? current : { count: 0, resetAt: now + windowMs };
        bucket.count += 1;
        local.set(key, bucket);
        return { count: bucket.count, resetMs: bucket.resetAt - now };
    };

    return async function hit(rawKey) {
        // Hashed: raw IPs and wallet addresses are not written into Redis keys.
        const key = crypto.createHash('sha256').update(String(rawKey)).digest('base64url').slice(0, 22);
        let result = null;
        if (store && store.kind === 'redis' && store.redis) {
            try {
                const [count, ttl] = await store.redis.eval(WINDOW_SCRIPT, 1, `${prefix}${key}`, String(windowMs));
                result = { count: Number(count), resetMs: Number(ttl) > 0 ? Number(ttl) : windowMs };
            } catch (error) {
                if (Date.now() - warned > 30_000) {
                    warned = Date.now();
                    console.warn(`[rate-limit] Redis unavailable, using a per-process window: ${error.message}`);
                }
            }
        }
        if (!result) result = localHit(key);
        return { ...result, limit, allowed: result.count <= limit };
    };
}

const EXEMPT_PATHS = new Set(['/health', '/health/ready']);

function createRequestRateLimit(store, env = process.env) {
    const limit = env.RATE_LIMIT_MAX === undefined || env.RATE_LIMIT_MAX === '' ? 120 : Number(env.RATE_LIMIT_MAX);
    if (!Number.isFinite(limit) || limit <= 0) return null;
    const windowMs = Number(env.RATE_LIMIT_WINDOW_MS) > 0 ? Number(env.RATE_LIMIT_WINDOW_MS) : 60_000;
    const hit = createWindowLimiter(store, { limit, windowMs, prefix: 'rl:http:' });
    return async (req, res, next) => {
        try {
            if (req.method === 'OPTIONS' || EXEMPT_PATHS.has(req.path.replace(/\/+$/, '') || '/')) return next();
            const result = await hit(req.ip || req.socket?.remoteAddress || 'unknown');
            res.setHeader('RateLimit-Limit', String(limit));
            res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - result.count)));
            res.setHeader('RateLimit-Reset', String(Math.ceil(result.resetMs / 1000)));
            if (!result.allowed) {
                res.setHeader('Retry-After', String(Math.ceil(result.resetMs / 1000)));
                return res.status(429).json({ code: 'RATE_LIMITED', error: 'Too many requests' });
            }
            next();
        } catch (error) {
            next(error);
        }
    };
}

/** Per-wallet chat limit (each chat may call the model and send transactions). Returns async (key) => boolean. */
function createUserRateLimit(store, perMinute) {
    const limit = Number.isFinite(perMinute) && perMinute > 0 ? perMinute : 20;
    const hit = createWindowLimiter(store, { limit, windowMs: 60_000, prefix: 'rl:chat:' });
    return async (key) => (await hit(key)).allowed;
}

module.exports = { validateStartupEnv, assertStartupEnv, createWindowLimiter, createRequestRateLimit, createUserRateLimit };

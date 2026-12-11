'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { validateStartupEnv, assertStartupEnv, createRequestRateLimit, createUserRateLimit } = require('../httpLimits');

const prod = (over = {}) => ({
    NODE_ENV: 'production',
    REDIS_URL: 'redis://redis:6379',
    DATABASE_URL: 'postgresql://u:p@db:5432/app',
    GROQ_API_KEY: 'gsk_test',
    AGENT_STORE_API_URL: 'http://backend.railway.internal:3001',
    SIGNING_SERVICE_TOKEN: 's'.repeat(40),
    CHATBOT_CORS_ORIGINS: 'https://app.example.com',
    ...over
});
const names = (env) => validateStartupEnv(env).map((p) => p.name);

test('accepts a complete production configuration', () => {
    assert.deepStrictEqual(validateStartupEnv(prod()), []);
});

test('production requires Redis, the database, the model key and CORS origins', () => {
    const missing = names(prod({ REDIS_URL: '', DATABASE_URL: '', GROQ_API_KEY: '', CHATBOT_CORS_ORIGINS: '' }));
    for (const name of ['REDIS_URL', 'DATABASE_URL', 'GROQ_API_KEY', 'CHATBOT_CORS_ORIGINS']) assert.ok(missing.includes(name), name);
});

test('rejects weak tokens, wildcard or path origins, and bad numbers', () => {
    assert.ok(names(prod({ SIGNING_SERVICE_TOKEN: 'short' })).includes('SIGNING_SERVICE_TOKEN'));
    assert.ok(names(prod({ CHATBOT_CORS_ORIGINS: '*' })).includes('CHATBOT_CORS_ORIGINS'));
    assert.ok(names(prod({ CHATBOT_CORS_ORIGINS: 'https://app.example.com/' })).includes('CHATBOT_CORS_ORIGINS'));
    assert.ok(names(prod({ RATE_LIMIT_MAX: 'lots' })).includes('RATE_LIMIT_MAX'));
});

test('development allows localhost and missing optional services', () => {
    assert.deepStrictEqual(validateStartupEnv({ AGENT_STORE_API_URL: 'http://127.0.0.1:3001', SIGNING_SERVICE_TOKEN: 's'.repeat(40), CHATBOT_CORS_ORIGINS: 'http://localhost:5173' }), []);
});

test('throws in production, warns otherwise, never prints values', () => {
    const logged = [];
    const log = { warn: (m) => logged.push(m), error: (m) => logged.push(m) };
    assert.throws(() => assertStartupEnv(prod({ SIGNING_SERVICE_TOKEN: 'leaky' }), log), /SIGNING_SERVICE_TOKEN/);
    assert.strictEqual(assertStartupEnv({ NODE_ENV: 'development', SIGNING_SERVICE_TOKEN: 'leaky' }, log).length > 0, true);
    assert.ok(!logged.join('\n').includes('leaky'));
});

function call(middleware, { path = '/api/chat', ip = '10.0.0.1' } = {}) {
    return new Promise((resolve) => {
        const out = { status: 200, headers: {} };
        const res = {
            setHeader: (n, v) => { out.headers[n] = v; },
            status: (code) => ({ json: () => { out.status = code; resolve(out); } })
        };
        middleware({ method: 'POST', path, ip, socket: {} }, res, () => resolve(out));
    });
}

test('request limit is on by default, off with RATE_LIMIT_MAX=0', () => {
    assert.ok(createRequestRateLimit(null, {}));
    assert.strictEqual(createRequestRateLimit(null, { RATE_LIMIT_MAX: '0' }), null);
});

test('request limit returns 429 with Retry-After and exempts health probes', async () => {
    const mw = createRequestRateLimit(null, { RATE_LIMIT_MAX: '1' });
    assert.strictEqual((await call(mw)).status, 200);
    const blocked = await call(mw);
    assert.strictEqual(blocked.status, 429);
    assert.ok(Number(blocked.headers['Retry-After']) > 0);
    assert.strictEqual((await call(mw, { ip: '10.0.0.2' })).status, 200);
    for (let i = 0; i < 3; i += 1) assert.strictEqual((await call(mw, { path: '/health' })).status, 200);
});

test('uses Redis when the store is Redis, with hashed keys, and falls back to memory on errors', async () => {
    const keys = [];
    const counts = new Map();
    const redisStore = { kind: 'redis', redis: { eval: async (_s, _n, key) => {
        keys.push(key); counts.set(key, (counts.get(key) || 0) + 1); return [counts.get(key), 60_000];
    } } };
    const chat = createUserRateLimit(redisStore, 2);
    assert.strictEqual(await chat('0xAbC'), true);
    assert.strictEqual(await chat('0xAbC'), true);
    assert.strictEqual(await chat('0xAbC'), false);
    assert.ok(keys.every((k) => k.startsWith('rl:chat:') && !k.includes('0xAbC')));

    const broken = createUserRateLimit({ kind: 'redis', redis: { eval: async () => { throw new Error('down'); } } }, 1);
    assert.strictEqual(await broken('w'), true);
    assert.strictEqual(await broken('w'), false);
});

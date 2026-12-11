'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../kvStore');
const { createChatHistory, OUTDATED_PREFIX } = require('../chatHistory');

const OWNER = '0x' + 'a'.repeat(40);
const OTHER = '0x' + 'b'.repeat(40);
const ACC = '0x' + 'c'.repeat(40);
const AGENT = '0x' + 'd'.repeat(40);
const ctx = (owner = OWNER, agent = AGENT) => ({ owner, chainId: 1, account: ACC, agent });

function setup(opts = {}) {
    let t = 1_000_000;
    const kv = createStore();
    const h = createChatHistory(kv, { now: () => t, ...opts });
    return { h, kv, advance: (ms) => { t += ms; } };
}

test('stores plain exchanges and returns them in order', async () => {
    const { h } = setup();
    await h.append(ctx(), 'hi', 'hello');
    await h.append(ctx(), 'balance?', 'You have 5 USDC');
    const list = await h.list(ctx());
    assert.deepEqual(list.map((x) => x.role), ['user', 'assistant', 'user', 'assistant']);
});

test('histories are isolated per signed-in wallet', async () => {
    const { h } = setup();
    await h.append(ctx(), 'secret', 'reply');
    assert.deepEqual(await h.list(ctx(OTHER)), []);
});

test('each assistant has its own conversation', async () => {
    const { h } = setup();
    await h.append(ctx(), 'q', 'a');
    assert.deepEqual(await h.list(ctx(OWNER, '0x' + 'e'.repeat(40))), []);
});

test('invalid identifiers never create a key', async () => {
    const { h } = setup();
    assert.equal(await h.append({ owner: 'x', chainId: 1, account: ACC, agent: AGENT }, 'a', 'b'), false);
    assert.deepEqual(await h.list({ owner: OWNER, chainId: -1, account: ACC, agent: AGENT }), []);
});

test('old and post-action answers are marked outdated for the model', async () => {
    const { h, advance } = setup();
    await h.append(ctx(), 'q1', 'a1');
    let msgs = await h.promptMessages(ctx());
    assert.equal(msgs[1].content, 'a1');
    await h.markStale(ctx());
    msgs = await h.promptMessages(ctx());
    assert.equal(msgs[1].content, OUTDATED_PREFIX + 'a1');
    await h.append(ctx(), 'q2', 'a2');
    advance(6 * 60 * 1000);
    msgs = await h.promptMessages(ctx());
    assert.ok(msgs[3].content.startsWith(OUTDATED_PREFIX));
    assert.equal(msgs[0].content, 'q1'); // user turns are never rewritten
});

test('expires after the idle window and the absolute cap', async () => {
    const { h, advance } = setup({ idleMs: 1000, absoluteMs: 5000 });
    await h.append(ctx(), 'q', 'a');
    advance(4000);
    assert.equal((await h.list(ctx())).length, 2); // record still present (memory store TTL is real-time; logic cap is injected clock)
    advance(2000);
    assert.deepEqual(await h.list(ctx()), []);
});

test('caps turns and text length, strips control characters', async () => {
    const { h } = setup({ maxTurns: 4, maxChars: 10 });
    for (let i = 0; i < 5; i++) await h.append(ctx(), `question-${i}-long-long`, `answer\u0000-${i}-long-long`);
    const list = await h.list(ctx());
    assert.equal(list.length, 4);
    assert.ok(list.every((x) => x.text.length <= 10 && !x.text.includes('\u0000')));
});

test('clear removes the conversation', async () => {
    const { h } = setup();
    await h.append(ctx(), 'q', 'a');
    await h.clear(ctx());
    assert.deepEqual(await h.list(ctx()), []);
});

test('store failures never throw', async () => {
    const h = createChatHistory({ get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); }, del: async () => {} });
    assert.equal(await h.append(ctx(), 'q', 'a'), false);
    assert.deepEqual(await h.list(ctx()), []);
});

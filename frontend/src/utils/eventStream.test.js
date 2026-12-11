import test from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelay, connectEventStream, parseSse } from './eventStream.js';

test('parseSse returns whole events and keeps the unfinished tail', () => {
  const { events, rest } = parseSse('id: 1\nevent: balance.changed\ndata: {"a":1}\n\n: keepalive\n\nevent: ping\ndata: {"at":"x"}\n\nid: 2\nda');
  assert.deepEqual(events.map((e) => [e.id, e.type]), [['1', 'balance.changed'], [undefined, 'ping']]);
  assert.deepEqual(events[0].data, { a: 1 });
  assert.equal(rest, 'id: 2\nda');
});

test('backoff grows, is capped and jittered', () => {
  assert.equal(backoffDelay(0, () => 0.5), 1000);
  assert.equal(backoffDelay(3, () => 0.5), 8000);
  assert.equal(backoffDelay(50, () => 0.5), 30000);
});

function streamOf(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({ start(controller) { for (const c of chunks) controller.enqueue(enc.encode(c)); controller.close(); } });
}

test('connectEventStream emits stream.open, skips pings and reconnects after the stream ends', async () => {
  const seen = [];
  let calls = 0;
  let stop;
  const done = new Promise((resolve) => {
    stop = connectEventStream({
      url: 'http://x/events/stream',
      sleep: async () => {},
      fetchImpl: async (_url, init) => {
        calls += 1;
        if (calls === 2) { resolve(); return new Response(streamOf([]), { status: 200 }); }
        if (calls > 2) return new Promise((_ok, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
        return new Response(streamOf(['event: balance.changed\ndata: {"chainId":1}\n\nevent: ping\ndata: {}\n\n']), { status: 200 });
      },
      onEvent: (e) => seen.push(e.type),
    });
  });
  await done;
  await new Promise((r) => setTimeout(r, 10));
  stop();
  assert.deepEqual(seen.slice(0, 3), ['stream.open', 'balance.changed', 'stream.open']);
  assert.ok(calls >= 2);
});

test('a failing connection backs off instead of spinning', async () => {
  let calls = 0;
  const sleeps = [];
  let stop;
  await new Promise((resolve) => {
    stop = connectEventStream({
      url: 'http://x', onEvent() {},
      sleep: (ms) => { sleeps.push(ms); if (sleeps.length === 3) { resolve(); return new Promise(() => {}); } return Promise.resolve(); },
      fetchImpl: async () => { calls += 1; return new Response('no', { status: 503 }); },
    });
  });
  stop();
  assert.ok(calls >= 3);
  assert.ok(sleeps[1] >= sleeps[0] * 1.0 - 1);
});

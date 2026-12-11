// Fetch-based Server-Sent Events client. EventSource cannot send the Authorization header, so the live stream is
// read with fetch. The stream carries only small "something changed" events; the client re-reads the database-backed
// API for the data. It never triggers RPC on its own.

/** Splits an SSE buffer into complete events; returns the events and the unfinished remainder. */
export function parseSse(buffer) {
  const events = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    let id;
    let type = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'id') id = value;
      else if (field === 'event') type = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length === 0) continue;
    let payload;
    try { payload = JSON.parse(data.join('\n')); } catch { payload = data.join('\n'); }
    events.push({ id, type, data: payload });
  }
  return { events, rest };
}

export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
  return Math.round(base * (0.75 + random() * 0.5));
}

/**
 * Opens the stream and keeps it open, reconnecting with backoff. `onEvent` gets every non-ping event, plus a
 * synthetic `stream.open` after each (re)connect so the caller can re-read the database once for anything missed.
 * Returns a function that closes the stream.
 */
export function connectEventStream({ url, fetchImpl, onEvent, onStatus, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const controller = new AbortController();
  let closed = false;

  async function run() {
    let attempt = 0;
    while (!closed) {
      try {
        const response = await fetchImpl(url, { headers: { Accept: 'text/event-stream' }, signal: controller.signal });
        if (!response.ok || !response.body) throw new Error(`stream failed with ${response.status}`);
        attempt = 0;
        onStatus?.('open');
        onEvent({ type: 'stream.open', data: null });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { events, rest } = parseSse(buffer);
          buffer = rest;
          for (const event of events) if (event.type !== 'ping') onEvent(event);
        }
      } catch (error) {
        if (closed || error?.name === 'AbortError') return;
        // A 401/403 will not fix itself on a tight loop; the normal backoff applies to every failure.
      }
      if (closed) return;
      onStatus?.('reconnecting');
      await sleep(backoffDelay(attempt));
      attempt += 1;
    }
  }

  void run();
  return () => {
    closed = true;
    controller.abort();
  };
}

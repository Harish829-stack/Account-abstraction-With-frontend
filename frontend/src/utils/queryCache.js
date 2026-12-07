// Small read-through cache for backend GETs.
//
// - A fresh entry (younger than its ttl) is served with NO network request, so moving between pages costs nothing.
// - Concurrent callers of the same key share one request (single-flight).
// - A push event from the backend invalidates entries by key prefix: the data stays available as stale while the
//   next read goes to the server, so a push is the only thing that forces a reload before the ttl runs out.
// - Failures never overwrite good data; the caller gets the error, and stale data stays readable via peekQuery.

const store = new Map(); // key -> { data, at, version }
const inflight = new Map(); // key -> { promise, version }
const versions = new Map(); // key -> number, bumped by every invalidation
const listeners = new Set();

const DEFAULT_TTL_MS = 30_000;

function versionOf(key) {
  return versions.get(key) || 0;
}

/** Time-to-live presets (ms) per kind of data. SSE invalidation makes the long ones safe. */
export const TTL = {
  account: 60_000,
  profile: 5 * 60_000,
  history: 30_000,
  market: 60_000,
  portfolio: 30_000,
  agents: 30_000,
  chat: 60_000,
  flags: 30_000,
  static: 60 * 60_000,
  chainState: 30_000,
  fees: 6_000,
};

export function peekQuery(key) {
  return store.get(key)?.data;
}

export function isFresh(key, ttlMs = DEFAULT_TTL_MS, now = Date.now()) {
  const entry = store.get(key);
  return !!entry && entry.version === versionOf(key) && now - entry.at < ttlMs;
}

/**
 * Returns the cached value while it is fresh, otherwise runs `fetcher` once (shared between callers) and caches it.
 * `force` skips the freshness check but still shares an in-flight request that started after the last invalidation.
 */
export function cachedQuery(key, fetcher, { ttlMs = DEFAULT_TTL_MS, force = false, minIntervalMs = 2_000, now = Date.now } = {}) {
  if (!force && isFresh(key, ttlMs, now())) return Promise.resolve(store.get(key).data);
  // Even a forced read is not repeated within `minIntervalMs`: callers that force "to be sure" cannot hammer the API.
  if (force && isFresh(key, minIntervalMs, now())) return Promise.resolve(store.get(key).data);

  const running = inflight.get(key);
  if (running && running.version === versionOf(key)) return running.promise;

  const version = versionOf(key);
  const promise = Promise.resolve()
    .then(fetcher)
    .then((data) => {
      // An invalidation that arrived while this request was running means its answer may already be out of date:
      // hand it to the caller but do not mark it fresh.
      const existing = store.get(key);
      if (!existing || existing.version <= version) store.set(key, { data, at: now(), version });
      return data;
    })
    .finally(() => {
      if (inflight.get(key)?.promise === promise) inflight.delete(key);
    });
  inflight.set(key, { promise, version });
  return promise;
}

/**
 * Marks every key that starts with `prefix` (or matches the predicate) as stale. The data stays readable through
 * peekQuery. Returns the number of keys marked, and tells subscribers so views can re-read.
 */
export function invalidateQueries(match) {
  const test = typeof match === 'function' ? match : (key) => key.startsWith(match);
  const hit = new Set();
  for (const key of [...store.keys(), ...inflight.keys()]) if (test(key)) hit.add(key);
  for (const key of hit) versions.set(key, versionOf(key) + 1);
  if (hit.size) for (const fn of listeners) fn([...hit]);
  return hit.size;
}

export function subscribeQueryInvalidation(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Drops everything (sign-out, wallet or chain switch). */
export function clearQueries() {
  store.clear();
  inflight.clear();
  versions.clear();
}

/** Builds a stable key: queryKey('overview', chainId, address) -> 'overview|11155111|0xabc...' */
export function queryKey(kind, ...parts) {
  return [kind, ...parts.map((p) => String(p ?? '').toLowerCase())].join('|');
}

/**
 * Called when the backend pushes a change. Marks the matching cached reads stale so the next read (one request,
 * shared by every screen) fetches fresh data; nothing is fetched here.
 * scopes: 'account' (balances, history, portfolio, aave position, dashboard), 'market', 'agents', 'chat', 'pause', 'all'
 */
export function invalidateForPush({ chainId, smartAccountAddress, scopes }) {
  const chain = String(chainId ?? '').toLowerCase();
  const account = String(smartAccountAddress ?? '').toLowerCase();
  const all = scopes.includes('all');
  const kinds = new Set();
  if (all || scopes.includes('account')) ['overview', 'history', 'portfolio', 'dashboard', 'aave', 'chainstate', 'owner', 'pmstate'].forEach((k) => kinds.add(k));
  if (all || scopes.includes('market')) ['market', 'aave', 'overview'].forEach((k) => kinds.add(k));
  if (all || scopes.includes('agents')) ['agents', 'pause'].forEach((k) => kinds.add(k));
  if (all || scopes.includes('history')) kinds.add('history');
  if (all || scopes.includes('chat')) kinds.add('chat');
  return invalidateQueries((key) => {
    const [kind, keyChain, keyAccount] = key.split('|');
    if (!kinds.has(kind) || keyChain !== chain) return false;
    // market data is chain-wide; everything else belongs to one account
    // market and paymaster data are per chain; everything else belongs to one account
    return kind === 'market' || kind === 'pmstate' || kind === 'owner' || keyAccount === account || keyAccount === '-';
  });
}

/**
 * After a successful write (POST/PATCH/PUT/DELETE) the cached reads of that account may be wrong. Marks them stale
 * (market data is untouched). Chat messages are excluded: the answer is already on screen and they would otherwise
 * reload the whole assistant list on every message.
 */
export function invalidateAfterWrite(method, url) {
  if (!method || ['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase())) return 0;
  if (/\/api\/chat(\/|\?|$)/.test(String(url))) return 0;
  const kinds = new Set(['agents', 'pause', 'overview', 'history', 'dashboard', 'portfolio', 'aave', 'chainstate', 'owner', 'pmstate']);
  return invalidateQueries((key) => kinds.has(key.split('|')[0]));
}

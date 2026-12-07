import { authenticatedFetch } from './auth';
import { cachedQuery, invalidateQueries, queryKey, TTL } from './queryCache';
export { invalidateForPush } from './queryCache';

const CONFIG_API_URL = import.meta.env.VITE_CONFIG_API_URL || "";

function getApiBase() {
  return CONFIG_API_URL.replace(/\/$/, "");
}

async function request(path, options = {}) {
  const base = getApiBase();
  if (!base) return null;

  const res = await authenticatedFetch(`${base}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const error = new Error(body.message || body.error || `Backend request failed: ${res.status}`);
    error.code = body.code;
    error.status = res.status;
    throw error;
  }

  if (res.status === 204) return null;
  return res.json();
}

export async function upsertSmartAccount({ address, ownerEoa, chainId, salt = "0x" }) {
  return request("/accounts/upsert", {
    method: "POST",
    body: JSON.stringify({ address, ownerEoa, chainId, salt }),
  });
}

/** The signed-in wallet's profile ({ username: string | null }). Null when the backend is not configured. */
export async function getProfile({ ownerEoa, force = false }) {
  if (!ownerEoa) return null;
  return cachedQuery(
    queryKey('profile', ownerEoa),
    () => request('/profile/me'),
    { ttlMs: TTL.profile, force },
  );
}

/** Uncached on purpose: the answer must reflect names taken a moment ago. */
export async function checkUsernameAvailable(name) {
  return request(`/profile/username-available?name=${encodeURIComponent(name)}`);
}

/** Sets the username once. Throws (with `status` 409/400) when taken, reserved, invalid or already set. */
export async function setUsername(name) {
  const result = await request('/profile/username', {
    method: 'PUT',
    body: JSON.stringify({ username: name }),
  });
  invalidateQueries('profile|');
  return result;
}

export async function saveUserOperation({
  hash,
  smartAccountAddress,
  ownerEoa,
  chainId,
  label,
  calldata = "0x",
  status = "pending",
  txHash,
  receipt,
}) {
  return request("/user-ops", {
    method: "POST",
    body: JSON.stringify({
      hash,
      smartAccountAddress,
      ownerEoa,
      chainId,
      label,
      calldata,
      status,
      txHash,
      receipt,
    }),
  });
}

export async function updateUserOperationStatus(hash, { status, txHash, confirmedBlock, confirmedAt, droppedAt, receipt }) {
  return request(`/user-ops/${hash}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status, txHash, confirmedBlock, confirmedAt, droppedAt, receipt }),
  });
}

export async function getUserOperation(hash) {
  return request(`/user-ops/${hash}`);
}

export async function getAccountHistory({ smartAccountAddress, chainId, limit = 10, force = false }) {
  const params = new URLSearchParams({ chainId: String(chainId), limit: String(limit) });
  return cachedQuery(
    queryKey('history', chainId, smartAccountAddress, limit),
    () => request(`/accounts/${smartAccountAddress}/history?${params.toString()}`),
    { ttlMs: TTL.history, force },
  );
}

/**
 * Everything the wallet shows about an account's chain state (balances, allowance, deployed, modules flag, market),
 * read from the backend database. No RPC and no sync trigger: the backend keeps it fresh and pushes changes.
 */
export async function getAccountOverview({ smartAccountAddress, chainId, force = false }) {
  if (!smartAccountAddress || !chainId) return null;
  const params = new URLSearchParams({ chainId: String(chainId) });
  return cachedQuery(
    queryKey('overview', chainId, smartAccountAddress),
    () => request(`/accounts/${smartAccountAddress}/overview?${params.toString()}`),
    { ttlMs: TTL.account, force },
  );
}

/** URL of the live push stream (Server-Sent Events). */
export function getEventStreamUrl() {
  const base = getApiBase();
  return base ? `${base}/events/stream` : null;
}

/**
 * Chain data the wallet needs beyond the ledger, read by the backend (one batched call, cached there): installed
 * modules, the account's EntryPoint deposit, and the signed-in wallet's own balances. The browser never calls an RPC node.
 */
export async function getAccountChainState({ smartAccountAddress, chainId, force = false }) {
  if (!smartAccountAddress || !chainId) return null;
  return cachedQuery(
    queryKey('chainstate', chainId, smartAccountAddress),
    () => request(`/chain/accounts/${smartAccountAddress}/state?chainId=${Number(chainId)}`),
    { ttlMs: TTL.chainState, force },
  );
}

/** The signed-in wallet's own ETH and USDC balance (works before a smart account exists). */
export async function getOwnerBalances({ chainId, ownerAddress, force = false }) {
  if (!chainId || !ownerAddress) return null;
  return cachedQuery(
    queryKey('owner', chainId, ownerAddress),
    () => request(`/chain/owner?chainId=${Number(chainId)}`),
    { ttlMs: TTL.chainState, force },
  );
}

export async function getPaymasterState({ chainId, force = false }) {
  if (!chainId) return null;
  return cachedQuery(
    queryKey('pmstate', chainId),
    () => request(`/chain/paymaster?chainId=${Number(chainId)}`),
    { ttlMs: TTL.market, force },
  );
}

/** Fresh EntryPoint nonce for an account and nonce key. Never cached: it must be current when the user sends. */
export async function getEntryPointNonce({ smartAccountAddress, chainId, key = 0 }) {
  const result = await request(`/chain/accounts/${smartAccountAddress}/nonce?chainId=${Number(chainId)}&key=${encodeURIComponent(BigInt(key).toString())}`);
  if (!result?.nonce) throw new Error('The backend could not read the account nonce.');
  return BigInt(result.nonce);
}

/** Raw network fee data (BigInt or null). Shared for a few seconds, so concurrent sends cost one backend read. */
export async function getNetworkFeeData({ chainId, force = false }) {
  const data = await cachedQuery(
    queryKey('fees', chainId),
    () => request(`/chain/fees?chainId=${Number(chainId)}`),
    { ttlMs: TTL.fees, force },
  );
  const big = (value) => (value === null || value === undefined ? null : BigInt(value));
  return { gasPrice: big(data?.gasPrice), maxFeePerGas: big(data?.maxFeePerGas), maxPriorityFeePerGas: big(data?.maxPriorityFeePerGas) };
}

/** Counterfactual smart account address of the signed-in wallet. It never changes, so it is cached for an hour. */
export async function getPredictedAccountAddress({ ownerAddress, chainId }) {
  const result = await cachedQuery(
    queryKey('predict', chainId, ownerAddress),
    () => request(`/chain/predict?owner=${ownerAddress}&chainId=${Number(chainId)}`),
    { ttlMs: TTL.static },
  );
  return result?.address || null;
}

/** Uniswap WETH to USDC quote (wei in, raw USDC out or null when there is no pool). */
export async function getSwapQuote({ chainId, amountInWei }) {
  const result = await cachedQuery(
    queryKey('quote', chainId, amountInWei),
    () => request(`/chain/quote?chainId=${Number(chainId)}&amountIn=${amountInWei}`),
    { ttlMs: 10_000 },
  );
  return result?.amountOut ?? null;
}

/** Allow-listed read of the recovery / passkey validator; returns the raw return data to decode with the ABI. */
export async function readModule({ chainId, to, data }) {
  const result = await cachedQuery(
    queryKey('module', chainId, to, data),
    () => request('/chain/module-read', { method: 'POST', body: JSON.stringify({ chainId: Number(chainId), to, data }) }),
    { ttlMs: 5_000 },
  );
  return result?.data ?? '0x';
}

export async function getMultisigState({ chainId, txHash } = {}) {
  const params = new URLSearchParams({ chainId: String(chainId) });
  if (txHash) params.set('txHash', txHash);
  return request(`/admin/multisig?${params.toString()}`);
}

export async function getMultisigTransactionHash({ chainId, to, value, data, operation, nonce }) {
  const result = await request(`/admin/multisig/hash?chainId=${Number(chainId)}`, {
    method: 'POST',
    body: JSON.stringify({ to, value: String(value), data, operation, nonce: String(nonce) }),
  });
  return result.hash;
}

export async function getDashboardSummary({ smartAccountAddress, chainId, force = false }) {
  const params = new URLSearchParams({ chainId: String(chainId) });
  return cachedQuery(
    queryKey('dashboard', chainId, smartAccountAddress),
    () => request(`/dashboard/${smartAccountAddress}?${params.toString()}`),
    { ttlMs: TTL.account, force },
  );
}

export async function revokePersistedAgent({ smartAccountAddress, agentAddress, chainId, txHashRevoke }) {
  return request(`/agents/${smartAccountAddress}/${agentAddress}/revoke`, {
    method: "PATCH",
    body: JSON.stringify({ chainId, txHashRevoke }),
  });
}

export async function revokeAllPersistedAgents({ smartAccountAddress, chainId, txHashRevoke }) {
  const params = new URLSearchParams({ chainId: String(chainId) });
  if (txHashRevoke) params.set("txHashRevoke", txHashRevoke);
  return request(`/agents/${smartAccountAddress}?${params.toString()}`, {
    method: "DELETE",
  });
}

export async function syncPersistedAgents({ smartAccountAddress, chainId, moduleInstalled, activeAgentAddresses }) {
  return request(`/agents/${smartAccountAddress}/sync`, {
    method: "POST",
    body: JSON.stringify({
      chainId,
      moduleInstalled,
      activeAgentAddresses,
    }),
  });
}

export async function getAdminConfig() {
  return request("/admin/config");
}

export async function upsertAdminChain(chain) {
  return request("/admin/chains", {
    method: "POST",
    body: JSON.stringify(chain),
  });
}

export async function updateAdminChain(chainId, patch) {
  return request(`/admin/chains/${chainId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function updateAdminChainContracts(chainId, contracts) {
  return request(`/admin/chains/${chainId}/contracts`, {
    method: "PATCH",
    body: JSON.stringify({ contracts }),
  });
}

export async function updateSharedContracts(contracts) {
  return request("/admin/shared-contracts", {
    method: "PATCH",
    body: JSON.stringify({ contracts }),
  });
}

export async function getObservabilitySummary() {
  return request("/observability/summary");
}

export async function getDebugUserOps({ status, chainId, limit = 10 } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (status) params.set("status", status);
  if (chainId) params.set("chainId", String(chainId));
  return request(`/observability/user-ops?${params.toString()}`);
}

export async function pollReceipts() {
  return request("/receipts/poll", { method: "POST" });
}

export async function pollIndexer() {
  return request("/indexer/poll", { method: "POST" });
}

/**
 * Trigger a backend ledger sync for a smart account.
 * The backend verifies real on-chain state and updates the DB.
 * This is fire-and-forget — the frontend never sends balance values.
 */
export async function syncAccountLedger({ smartAccountAddress, chainId, actionTag, actionTags, txHash }) {
  if (!smartAccountAddress || !chainId || !actionTag) return null;
  invalidateQueries((key) => key.includes(`|${String(chainId)}|${String(smartAccountAddress).toLowerCase()}`));
  return request(`/accounts/${smartAccountAddress}/sync`, {
    method: "POST",
    body: JSON.stringify({ chainId, actionTag, actionTags, txHash }),
  });
}

export async function submitActionEvent({ smartAccountAddress, chainId, tags, userOpHash, txHash, metadata }) {
  if (!smartAccountAddress || !chainId || !Array.isArray(tags) || tags.length === 0) return null;
  return request('/actions/events', {
    method: 'POST',
    body: JSON.stringify({
      account: smartAccountAddress,
      chainId,
      tags,
      userOpHash,
      txHash,
      metadata,
    }),
  });
}

/**
 * Like syncAccountLedger but AWAITS the backend sync completion and returns
 * the freshly updated ledger. Use this for FULL_SYNC on wallet connect so
 * the portfolio is guaranteed to be up-to-date before the UI renders.
 *
 * Falls back to fire-and-forget if the awaited call times out (>15s).
 */
export async function syncAccountLedgerAndWait({ smartAccountAddress, chainId, actionTag = 'FULL_SYNC', txHash } = {}) {
  if (!smartAccountAddress || !chainId) return null;
  try {
    return await request(`/accounts/${smartAccountAddress}/sync-await`, {
      method: "POST",
      body: JSON.stringify({ chainId, actionTag, txHash }),
    });
  } catch (err) {
    // Fallback: fire-and-forget, don't block UI
    console.warn('[backendApi] sync-await failed, falling back to fire-and-forget:', err.message);
    return syncAccountLedger({ smartAccountAddress, chainId, actionTag, txHash });
  }
}

/** Off-chain stop for all of an account's assistants (instant, no gas; the signing service refuses while paused). */
export async function getAgentPause({ smartAccountAddress, chainId, force = false }) {
  return cachedQuery(
    queryKey('pause', chainId, smartAccountAddress),
    () => request(`/agents/${smartAccountAddress}/pause?chainId=${Number(chainId)}`),
    { ttlMs: TTL.flags, force },
  );
}

export async function setAgentPause({ smartAccountAddress, chainId, paused, reason }) {
  const result = await request(`/agents/${smartAccountAddress}/pause`, {
    method: "POST",
    body: JSON.stringify({ chainId: Number(chainId), paused, reason }),
  });
  invalidateQueries(queryKey('pause', chainId, smartAccountAddress));
  return result;
}

// ── Reads served by the chatbot / financial service (database-backed there). One cache, shared by every screen. ──
const FINANCIAL_API = (import.meta.env.VITE_FINANCIAL_AGENT_URL || import.meta.env.VITE_CHATBOT_API_URL || "http://127.0.0.1:3002").replace(/\/$/, "");
const CHATBOT_API = (import.meta.env.VITE_CHATBOT_API_URL || "http://127.0.0.1:3002").replace(/\/$/, "");

async function getJson(url, label) {
  const res = await authenticatedFetch(url);
  if (!res.ok) throw new Error(`${label} request failed with ${res.status}`);
  return res.json();
}

export function getFinancialPortfolio({ chainId, smartAccountAddress, force = false }) {
  return cachedQuery(
    queryKey('portfolio', chainId, smartAccountAddress),
    () => getJson(`${FINANCIAL_API}/api/financial/portfolio/${chainId}/${smartAccountAddress}`, 'Portfolio'),
    { ttlMs: TTL.portfolio, force },
  );
}

/** Returns the `prices` object. */
export function getMarketPrices({ chainId, force = false }) {
  return cachedQuery(
    queryKey('market', chainId),
    () => getJson(`${FINANCIAL_API}/api/financial/market/prices?chainId=${chainId}`, 'Price').then((payload) => payload.prices),
    { ttlMs: TTL.market, force },
  );
}

/** Aave USDC market, plus the account's position when an address is given. */
export function getAaveUsdc({ chainId, smartAccountAddress, force = false }) {
  const url = smartAccountAddress
    ? `${FINANCIAL_API}/api/financial/aave/${chainId}/usdc/${smartAccountAddress}`
    : `${FINANCIAL_API}/api/financial/aave/${chainId}/usdc`;
  return cachedQuery(
    queryKey('aave', chainId, smartAccountAddress || '-'),
    () => getJson(url, 'Aave'),
    { ttlMs: TTL.market, force },
  );
}

export function getAgentStatus({ chainId, smartAccountAddress, force = false }) {
  return cachedQuery(
    queryKey('agents', chainId, smartAccountAddress),
    () => getJson(`${CHATBOT_API}/api/agent/status/${smartAccountAddress}?chainId=${chainId}`, 'Agent status'),
    { ttlMs: TTL.agents, force },
  );
}

export function getChatHistory({ chainId, smartAccountAddress, agentAddress, force = false }) {
  return cachedQuery(
    queryKey('chat', chainId, smartAccountAddress, agentAddress),
    () => getJson(`${CHATBOT_API}/api/chat/history/${smartAccountAddress}?chainId=${chainId}&agentAddress=${agentAddress}`, 'Chat history'),
    { ttlMs: TTL.chat, force },
  );
}

import { authenticatedFetch } from './auth';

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

export async function getAccountHistory({ smartAccountAddress, chainId, limit = 10 }) {
  const params = new URLSearchParams({ chainId: String(chainId), limit: String(limit) });
  return request(`/accounts/${smartAccountAddress}/history?${params.toString()}`);
}

/**
 * Everything the wallet shows about an account's chain state (balances, allowance, deployed, modules flag, market),
 * read from the backend database. No RPC and no sync trigger: the backend keeps it fresh and pushes changes.
 */
export async function getAccountOverview({ smartAccountAddress, chainId }) {
  if (!smartAccountAddress || !chainId) return null;
  const params = new URLSearchParams({ chainId: String(chainId) });
  return request(`/accounts/${smartAccountAddress}/overview?${params.toString()}`);
}

/** URL of the live push stream (Server-Sent Events). */
export function getEventStreamUrl() {
  const base = getApiBase();
  return base ? `${base}/events/stream` : null;
}

export async function getDashboardSummary({ smartAccountAddress, chainId }) {
  const params = new URLSearchParams({ chainId: String(chainId) });
  return request(`/dashboard/${smartAccountAddress}?${params.toString()}`);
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
export async function getAgentPause({ smartAccountAddress, chainId }) {
  return request(`/agents/${smartAccountAddress}/pause?chainId=${Number(chainId)}`);
}

export async function setAgentPause({ smartAccountAddress, chainId, paused, reason }) {
  return request(`/agents/${smartAccountAddress}/pause`, {
    method: "POST",
    body: JSON.stringify({ chainId: Number(chainId), paused, reason }),
  });
}

/**
 * The owner sees assistants, not session keys. Agents created together (same groupId) are one assistant such as
 * "all rounder (ERC20, NATIVE)"; each member is still its own on-chain session with its own limits.
 */
const lower = (value) => String(value || "").toLowerCase();

export function groupAssistants(agents = []) {
  const groups = new Map();
  for (const agent of agents) {
    if (!agent?.agentAddress) continue;
    const key = agent.groupId || lower(agent.agentAddress);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(agent);
  }
  return [...groups.entries()].map(([id, members]) => {
    // Stable primary: the same member every time, so the chat keeps its identity while members come and go.
    const sorted = [...members].sort((a, b) => lower(a.agentAddress).localeCompare(lower(b.agentAddress)));
    const scopes = [...new Set(sorted.map((m) => m.scope).filter(Boolean))].sort();
    const expiries = sorted.map((m) => Number(m.validUntil || 0)).filter(Boolean);
    return {
      ...sorted[0],
      id,
      members: sorted,
      scopes,
      scope: scopes.join(","),
      limits: Object.fromEntries(sorted.map((m) => [m.scope, m.maxAmount])),
      maxAmount: sorted.length === 1 ? sorted[0].maxAmount : undefined,
      validUntil: expiries.length ? Math.min(...expiries) : sorted[0].validUntil,
    };
  });
}

export const assistantLabel = (assistant) =>
  `${assistant.name || "Assistant"} (${assistant.scopes.map((s) => s.toUpperCase()).join(", ")})`;

export const isAssistantMember = (assistant, address) =>
  Boolean(assistant?.members?.some((m) => lower(m.agentAddress) === lower(address)));

const DECIMALS = { native: 18, uniswap: 18, erc20: 6 };
const SYMBOL = { native: "ETH", uniswap: "ETH", erc20: "USDC" };

/** Smallest-unit integer string -> trimmed decimal string, without floating point. */
export function formatUnitsExact(raw, decimals) {
  let value;
  try { value = BigInt(String(raw ?? "0").split(".")[0] || "0"); } catch { value = 0n; }
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const frac = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "").slice(0, 8);
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * One row per permission (agent + scope) for the owner's table: per-transaction limit, how much of the cumulative
 * budget is used, and how many of the allowed operations have been used. Usage comes from the database, which the
 * backend updates when each agent operation is included on-chain.
 */
export function agentUsageRows(assistant) {
  return (assistant?.members || []).map((m) => {
    const decimals = DECIMALS[m.scope] ?? 18;
    const symbol = SYMBOL[m.scope] || "";
    const used = formatUnitsExact(m.spentUnits, decimals);
    const budgetRaw = m.budget != null && m.budget !== "" ? String(m.budget) : null;
    let percent = null;
    if (budgetRaw !== null) {
      try {
        const scale = 10n ** BigInt(decimals);
        const [w, f = ""] = budgetRaw.split(".");
        const budgetUnits = BigInt(w || "0") * scale + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
        if (budgetUnits > 0n) percent = Math.min(100, Number((BigInt(String(m.spentUnits || "0").split(".")[0] || "0") * 10000n) / budgetUnits) / 100);
      } catch { percent = null; }
    }
    return {
      key: m.agentAddress,
      scope: m.scope,
      symbol,
      perTx: m.maxAmount ?? null,
      used,
      budget: budgetRaw,
      percent,
      uses: Number(m.usesCount || 0),
      maxUses: m.maxUses ? Number(m.maxUses) : null,
      status: m.status || (m.revoked ? "revoked" : "active"),
    };
  });
}

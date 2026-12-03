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

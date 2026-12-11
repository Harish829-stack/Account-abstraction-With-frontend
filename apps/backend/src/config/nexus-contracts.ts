import * as ss from "@aa/smart-sessions";

/**
 * Shared contracts that are fixed by the official Biconomy Nexus 1.3.3 deployment and the canonical
 * SmartSessions v1 module (same address on every chain). They are code constants, never read from the
 * database or env, so a stale SharedContract row cannot point the app at the retired Nexus 1.2.1 fork.
 */
export const CANONICAL_SHARED_CONTRACTS: Readonly<Record<string, string>> = Object.freeze({
  ENTRY_POINT: ss.NEXUS.ENTRY_POINT_V07,
  FACTORY: ss.NEXUS.FACTORY,
  NEXUS_IMPLEMENTATION: ss.NEXUS.IMPLEMENTATION,
  NEXUS_BOOTSTRAP: ss.NEXUS.BOOTSTRAP,
  K1_VALIDATOR: ss.NEXUS.K1_MEE_VALIDATOR,
  SMART_SESSIONS: ss.ADDRESSES.SMART_SESSIONS
});

/** Keys of the retired Nexus 1.2.1 stack; dropped from config responses and rejected on update. */
export const RETIRED_SHARED_CONTRACT_KEYS: ReadonlySet<string> = new Set([
  "CREATE3_FACTORY", "OLD_EOA_FACTORY", "SESSION_KEY_VALIDATOR", "WEBAUTHN_VALIDATOR_OLD", "K1_VALIDATOR_FACTORY"
]);

/** Database/env shared contracts with retired keys removed and canonical keys forced. */
export function withCanonicalSharedContracts(map: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, address] of Object.entries(map)) {
    if (address && !RETIRED_SHARED_CONTRACT_KEYS.has(key)) out[key] = address;
  }
  return { ...out, ...CANONICAL_SHARED_CONTRACTS };
}

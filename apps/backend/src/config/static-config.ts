import type { AppConfigResponse } from "./config.types";
import { CANONICAL_SHARED_CONTRACTS, withCanonicalSharedContracts } from "./nexus-contracts";
import { buildChainSeed } from "./chains-env";

const env = process.env;

// Nexus 1.3.3 + SmartSessions addresses are canonical constants (see nexus-contracts.ts).
// Only the project's own modules (v2, deployed by scripts/deployModulesV2.ts) come from env.
export const SHARED_CONTRACT_SEED: Record<string, string> = {
  ...CANONICAL_SHARED_CONTRACTS,
  SOCIAL_RECOVERY_VALIDATOR: env.SOCIAL_RECOVERY_VALIDATOR || "",
  WEBAUTHN_VALIDATOR: env.WEBAUTHN_VALIDATOR || ""
};

/** Built from ENABLED_CHAIN_IDS + CHAIN_<id>_* in this service's .env (see chains-env.ts). */
export const CHAIN_CONFIG_SEED = buildChainSeed();

export const STATIC_CONFIG_RESPONSE: AppConfigResponse = {
  chains: CHAIN_CONFIG_SEED.filter((chain) => chain.isActive),
  sharedContracts: withCanonicalSharedContracts(SHARED_CONTRACT_SEED)
};

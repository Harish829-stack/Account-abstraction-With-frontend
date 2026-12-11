// Minimal Hardhat config for the local end-to-end tests (scripts/run-e2e.sh): an in-process chain on the Prague
// hardfork (no EIP-7825 per-transaction gas cap) with room for the canonical SmartSessions + Nexus deployments.
export default {
  networks: {
    default: { type: "edr-simulated", chainType: "l1", hardfork: "prague", blockGasLimit: 16000000n, allowUnlimitedContractSize: true },
  },
};

import hardhatToolboxMochaEthersPlugin from "@nomicfoundation/hardhat-toolbox-mocha-ethers";
import hardhatVerifyPlugin from "@nomicfoundation/hardhat-verify";
import { defineConfig } from "hardhat/config";
import "dotenv/config";
import fs from "node:fs";

// Networks are built from the chains enabled in the root .env (ENABLED_CHAIN_IDS), using the
// shared catalog in packages/chains. Pick one with `--network <slug>`, e.g. `--network base-sepolia`.
const catalog = JSON.parse(fs.readFileSync(new URL("./packages/chains/chain-catalog.json", import.meta.url), "utf8"));

function hardhatNetworks() {
  const ids = (process.env.ENABLED_CHAIN_IDS || "").split(",").map((v) => v.trim()).filter(Boolean);
  const networks: Record<string, any> = {};
  for (const id of ids) {
    const entry = catalog.chains[id];
    if (!entry) throw new Error(`ENABLED_CHAIN_IDS lists chain ${id}, which is not in packages/chains/chain-catalog.json`);
    networks[entry.slug] = {
      type: "http",
      chainType: id === "11155111" ? "l1" : "generic",
      url: process.env[`CHAIN_${id}_RPC_URL`] || entry.defaultRpcUrl,
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
    };
  }
  return networks;
}

export default defineConfig({
  plugins: [
    hardhatToolboxMochaEthersPlugin,
    hardhatVerifyPlugin,
  ],

  solidity: {
    profiles: {
      default: {
        version: "0.8.27",
        settings: {
          viaIR: true,
          optimizer: {
            enabled: true,
            runs: 200,
            details: { yul: true },
          },
          evmVersion: "cancun",
        },
      },
    },
  },

  networks: hardhatNetworks(),

  etherscan: {
    apiKey: {
      sepolia: process.env.ETHERSCAN_API_KEY || "",
      polygonAmoy: process.env.POLYGONSCAN_API_KEY || "",
      arbitrumSepolia: process.env.ARBISCAN_API_KEY || "",
      baseSepolia: process.env.BASESCAN_API_KEY || process.env.ETHERSCAN_API_KEY || "",
    },
  },
});

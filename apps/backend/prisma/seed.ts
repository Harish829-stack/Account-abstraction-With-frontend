import { PrismaClient } from "@prisma/client";
import { CHAIN_CONFIG_SEED, SHARED_CONTRACT_SEED } from "../src/config/static-config";

const prisma = new PrismaClient();
const bootstrapOnly = process.env.PRISMA_SEED_MODE === "bootstrap";

async function main() {
  for (const [key, address] of Object.entries(SHARED_CONTRACT_SEED)) {
    if (!address) continue;
    await prisma.sharedContract.upsert({
      where: { key },
      update: bootstrapOnly ? {} : { address },
      create: { key, address }
    });
  }

  for (const chainConfig of CHAIN_CONFIG_SEED) {
    const data = {
      name: chainConfig.name,
      rpcUrl: chainConfig.rpcUrl,
      bundlerUrl: chainConfig.bundlerUrl,
      explorerUrl: chainConfig.explorerUrl,
      explorerApiUrl: chainConfig.explorerApiUrl,
      explorerApiChainId: chainConfig.explorerApiChainId,
      nativeSymbol: chainConfig.nativeCurrency.symbol,
      nativeName: chainConfig.nativeCurrency.name,
      nativeDecimals: chainConfig.nativeCurrency.decimals,
      isTestnet: chainConfig.isTestnet,
      isActive: chainConfig.isActive,
      viewOnly: chainConfig.viewOnly,
      minPriorityFeeWei: chainConfig.minPriorityFeeWei,
      minFeeWei: chainConfig.minFeeWei
    };
    // ENABLED_CHAIN_IDS in .env is the source of truth for which chains are active, so the
    // enabled flag and endpoints are re-synced on every start, even in bootstrap mode.
    const chain = await prisma.chain.upsert({
      where: { chainId: chainConfig.chainId },
      update: bootstrapOnly
        ? { isActive: data.isActive, viewOnly: data.viewOnly, ...(chainConfig.isActive ? { rpcUrl: data.rpcUrl, bundlerUrl: data.bundlerUrl } : {}) }
        : data,
      create: { chainId: chainConfig.chainId, ...data }
    });

    for (const [key, address] of Object.entries(chainConfig.contracts)) {
      if (!address) continue;
      await prisma.chainContract.upsert({
        where: { chainId_key: { chainId: chain.id, key } },
        update: bootstrapOnly ? {} : { address },
        create: { chainId: chain.id, key, address }
      });
    }
  }
}

main()
  .finally(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });

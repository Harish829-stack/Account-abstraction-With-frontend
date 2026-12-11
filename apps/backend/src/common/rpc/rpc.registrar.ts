import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { getRpcGateway, parseUrlList } from "./index";

const REFRESH_MS = 5 * 60_000;

/**
 * Tells the gateway which endpoints back each chain. The primary URL comes from the database (the value every
 * caller already passes in); fallbacks come from `CHAIN_<id>_RPC_FALLBACK_URLS` (comma separated).
 */
@Injectable()
export class RpcRegistrar implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RpcRegistrar.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    try {
      const chains = await this.prisma.chain.findMany({
        where: { rpcUrl: { not: "" } },
        select: { chainId: true, name: true, rpcUrl: true, bundlerUrl: true }
      });
      const gateway = getRpcGateway();
      for (const chain of chains) {
        const fallbacks = parseUrlList(process.env[`CHAIN_${chain.chainId}_RPC_FALLBACK_URLS`]);
        gateway.registerPool(chain.rpcUrl, fallbacks, `${chain.chainId}`);
        // Bundlers get their own pool so a second bundler can take over when the first one fails ("fetch failed").
        if (chain.bundlerUrl) {
          const bundlerFallbacks = parseUrlList(process.env[`CHAIN_${chain.chainId}_BUNDLER_FALLBACK_URLS`]);
          gateway.registerPool(chain.bundlerUrl, bundlerFallbacks, `${chain.chainId}:bundler`);
          void gateway.verifyChainId(chain.bundlerUrl, chain.chainId).then((result) => {
            if (result.wrong > 0) this.logger.error(`Chain ${chain.chainId}: ${result.wrong} bundler endpoint(s) report a different chain id and are excluded`);
          }).catch(() => undefined);
        }
        // Do not block startup on this; a wrong-network fallback is excluded as soon as the check answers.
        void gateway.verifyChainId(chain.rpcUrl, chain.chainId).then((result) => {
          if (result.wrong > 0) this.logger.error(`Chain ${chain.chainId}: ${result.wrong} RPC endpoint(s) report a different chain id and are excluded`);
        }).catch(() => undefined);
      }
      this.logger.log(`RPC gateway ready for ${chains.length} chain(s)`);
    } catch (error) {
      // Calls still work: unregistered URLs get a single-endpoint pool on first use.
      this.logger.warn(`RPC pool registration failed: ${(error as Error).message}`);
    }
  }
}

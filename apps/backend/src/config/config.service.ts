import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { STATIC_CONFIG_RESPONSE } from "./static-config";
import { withCanonicalSharedContracts } from "./nexus-contracts";
import { getEnabledChainIds } from "./chains-env";
import type { AppConfigResponse, ChainContractKey, SerializedChainConfig } from "./config.types";

const CONFIG_CACHE_KEY = "app_config";
const CONFIG_CACHE_TTL_SECONDS = 60;

interface ChainRecord {
  chainId: number;
  name: string;
  rpcUrl: string;
  bundlerUrl: string;
  explorerUrl: string;
  explorerApiUrl: string | null;
  explorerApiChainId: number | null;
  nativeSymbol: string;
  nativeName: string;
  nativeDecimals: number;
  isTestnet: boolean;
  isActive: boolean;
  viewOnly: boolean;
  minPriorityFeeWei: string;
  minFeeWei: string;
  contracts: Array<{ key: string; address: string }>;
}

@Injectable()
export class ConfigService {
  private readonly logger = new Logger(ConfigService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService
  ) {}

  async getConfig(): Promise<AppConfigResponse> {
    const cached = await this.redis.get(CONFIG_CACHE_KEY);
    if (cached) {
      try {
        return JSON.parse(cached) as AppConfigResponse;
      } catch (error) {
        this.logger.warn(`Ignoring invalid cached config: ${(error as Error).message}`);
        await this.redis.del(CONFIG_CACHE_KEY);
      }
    }

    const payload = await this.loadFromDatabase();
    await this.redis.setJson(CONFIG_CACHE_KEY, payload, CONFIG_CACHE_TTL_SECONDS);
    return payload;
  }

  async invalidateConfigCache(): Promise<void> {
    await this.redis.del(CONFIG_CACHE_KEY);
  }

  private async loadFromDatabase(): Promise<AppConfigResponse> {
    try {
      const [chains, shared] = await Promise.all([
        this.prisma.chain.findMany({
          where: { isActive: true, chainId: { in: getEnabledChainIds() } },
          include: { contracts: true },
          orderBy: { chainId: "asc" }
        }),
        this.prisma.sharedContract.findMany({ orderBy: { key: "asc" } })
      ]);

      if (chains.length === 0) {
        return STATIC_CONFIG_RESPONSE;
      }

      return {
        chains: chains.map((chain) => this.serializeChain(chain)),
        sharedContracts: withCanonicalSharedContracts(Object.fromEntries(
          shared.map((contract) => [contract.key, contract.address])
        ))
      };
    } catch (error) {
      this.logger.warn(`Falling back to static config: ${(error as Error).message}`);
      return STATIC_CONFIG_RESPONSE;
    }
  }

  /**
   * GET /config is public, and the bundler URL usually carries a provider API key. With CONFIG_BUNDLER_VIA_PROXY=true
   * (and PUBLIC_API_URL set) clients get the backend proxy URLs instead and the key never leaves the server.
   * Clients must then send their wallet session token (Authorization: Bearer ...) with bundler/paymaster calls.
   */
  private providerUrls(chain: ChainRecord): { bundlerUrl: string; paymasterServiceUrl?: string } {
    const publicApi = (process.env.PUBLIC_API_URL || "").replace(/\/+$/, "");
    if (process.env.CONFIG_BUNDLER_VIA_PROXY === "true" && /^https?:\/\//.test(publicApi)) {
      return { bundlerUrl: `${publicApi}/bundler/${chain.chainId}`, paymasterServiceUrl: `${publicApi}/paymaster/${chain.chainId}` };
    }
    return { bundlerUrl: chain.bundlerUrl };
  }

  private serializeChain(chain: ChainRecord): SerializedChainConfig {
    return {
      chainId: chain.chainId,
      name: chain.name,
      isTestnet: chain.isTestnet,
      isActive: chain.isActive,
      viewOnly: chain.viewOnly,
      rpcUrl: chain.rpcUrl,
      ...this.providerUrls(chain),
      explorerUrl: chain.explorerUrl,
      explorerApiUrl: chain.explorerApiUrl || undefined,
      explorerApiChainId: chain.explorerApiChainId || undefined,
      nativeCurrency: {
        name: chain.nativeName,
        symbol: chain.nativeSymbol,
        decimals: chain.nativeDecimals
      },
      minPriorityFeeWei: chain.minPriorityFeeWei,
      minFeeWei: chain.minFeeWei,
      contracts: Object.fromEntries(
        chain.contracts
          .filter((contract) => Boolean(contract.address))
          .map((contract) => [contract.key as ChainContractKey, contract.address])
      )
    };
  }
}

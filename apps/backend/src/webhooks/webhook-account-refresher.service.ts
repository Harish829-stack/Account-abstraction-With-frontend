import { Injectable, Logger } from "@nestjs/common";
import { SyncService } from "../sync/sync.service";

export interface RefreshResult {
  refreshed: number;
  failed: number;
}

/**
 * Brings an account's balances and session state up to date by reading the chain (state, not events). A webhook only
 * says "something happened"; this is what turns that into the wallet showing the right numbers, including for events
 * the UserOperation indexer does not index (plain transfers, module and session changes).
 */
@Injectable()
export class WebhookAccountRefresher {
  private readonly logger = new Logger(WebhookAccountRefresher.name);

  constructor(private readonly sync: SyncService) {}

  /** Never throws: every account is attempted and the failures are counted, so callers can retry what failed. */
  async refresh(chainId: number, addresses: string[]): Promise<RefreshResult> {
    const result: RefreshResult = { refreshed: 0, failed: 0 };
    for (const address of addresses) {
      try {
        await this.sync.syncAccount(address, chainId, "FULL_SYNC");
        result.refreshed += 1;
      } catch (error) {
        result.failed += 1;
        this.logger.warn(`Refresh of ${address} on chain ${chainId} failed: ${(error as Error).message.slice(0, 160)}`);
      }
    }
    return result;
  }
}

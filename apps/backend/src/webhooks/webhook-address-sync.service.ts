import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { AlchemyWebhookClient, MAX_ADDRESSES_PER_REQUEST, WebhookAdminError } from "./alchemy-webhook.client";
import { loadWebhookConfig } from "./webhook.config";
import { WebhookRepository } from "./webhook.repository";

export interface SyncSummary {
  chains: number;
  registered: number;
  failedChains: number;
}

const MAX_BATCHES_PER_CHAIN_PER_RUN = 10;

/**
 * Keeps the provider's watch-list in step with our smart accounts. It is a reconcile loop rather than a hook on
 * account creation: new accounts are marked unsynced by default, so anything missed (provider outage, restart,
 * a webhook that was recreated) is picked up on the next pass without extra bookkeeping.
 */
@Injectable()
export class WebhookAddressSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookAddressSyncService.name);
  private readonly config = loadWebhookConfig();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly retryAfter = new Map<number, number>();
  private readonly failures = new Map<number, number>();

  constructor(
    private readonly repository: WebhookRepository,
    private readonly client: AlchemyWebhookClient
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled) return;
    if (!this.client.isConfigured()) {
      this.logger.warn("Webhooks are on but ALCHEMY_AUTH_TOKEN / ALCHEMY_WEBHOOK_IDS are missing: accounts will not be registered, the backup poll still runs");
      return;
    }
    this.timer = setInterval(() => void this.syncAll(), this.config.reconcileIntervalMs);
    this.timer.unref?.();
    void this.syncAll();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async syncAll(now = Date.now()): Promise<SyncSummary> {
    const summary: SyncSummary = { chains: 0, registered: 0, failedChains: 0 };
    if (this.running) return summary;
    this.running = true;
    try {
      for (const chainId of this.client.chainsWithWebhook()) {
        if ((this.retryAfter.get(chainId) ?? 0) > now) continue;
        summary.chains += 1;
        try {
          summary.registered += await this.syncChain(chainId);
          this.failures.delete(chainId);
        } catch (error) {
          summary.failedChains += 1;
          const count = (this.failures.get(chainId) ?? 0) + 1;
          this.failures.set(chainId, count);
          const retryable = error instanceof WebhookAdminError ? error.retryable : true;
          // Back off per chain: 1 min, 2, 4 ... up to 30 min. Non-retryable errors wait the maximum.
          const delay = retryable ? Math.min(30 * 60_000, 60_000 * 2 ** (count - 1)) : 30 * 60_000;
          this.retryAfter.set(chainId, now + delay);
          this.logger.warn(`Address sync failed for chain ${chainId}: ${(error as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
    return summary;
  }

  /** Re-register everything, e.g. after the webhook was deleted and recreated in the Alchemy dashboard. */
  async resync(chainId?: number): Promise<number> {
    const result = await this.repository.clearAccountSync(chainId);
    if (chainId === undefined) this.retryAfter.clear(); else this.retryAfter.delete(chainId);
    return result.count;
  }

  private async syncChain(chainId: number): Promise<number> {
    const webhookId = this.client.webhookIdFor(chainId);
    if (!webhookId) return 0;
    let registered = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_CHAIN_PER_RUN; batch += 1) {
      const accounts = await this.repository.listUnsyncedAccounts(chainId, MAX_ADDRESSES_PER_REQUEST);
      if (accounts.length === 0) break;
      // Mark synced only after the provider accepted the batch; a failure leaves them for the next pass.
      await this.client.addAddresses(webhookId, accounts.map((account) => account.address));
      await this.repository.markAccountsSynced(accounts.map((account) => account.id));
      registered += accounts.length;
      if (accounts.length < MAX_ADDRESSES_PER_REQUEST) break;
    }
    return registered;
  }
}

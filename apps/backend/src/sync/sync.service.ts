import { Injectable, Logger } from "@nestjs/common";
import * as ss from "@aa/smart-sessions";
import { AccountsRepository } from "../accounts/accounts.repository";
import { ChainReaderService, type LedgerSyncTag } from "../common/chain-reader";
import { ActionTag, expandActionTags, type ActionTag as ActionTagType } from "../common/action-tags";

export const VALID_ACTION_TAGS = new Set<ActionTagType>(Object.values(ActionTag));

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    private readonly repo: AccountsRepository,
    private readonly chainReader: ChainReaderService
  ) {}

  /** In-flight and recently finished syncs, keyed by account+chain+tag. */
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly finishedAt = new Map<string, number>();
  private readonly cooldownMs = Number(process.env.ACCOUNT_SYNC_COOLDOWN_MS) >= 0 && process.env.ACCOUNT_SYNC_COOLDOWN_MS !== undefined
    ? Number(process.env.ACCOUNT_SYNC_COOLDOWN_MS) : 3_000;

  /**
   * Each sync costs several RPC reads, and the endpoints are public to every signed-in user (fire-and-forget).
   * Identical concurrent requests share one run, and a repeat within the cooldown is skipped, so a client loop
   * cannot turn into an RPC flood. A sync for a specific transaction (txHash) is never skipped by the cooldown.
   */
  async syncAccount(address: string, chainId: number, actionTag: LedgerSyncTag, txHash?: string): Promise<void> {
    const key = `${chainId}|${address.toLowerCase()}|${actionTag}`;
    const running = this.inflight.get(key);
    if (running) return running;
    if (!txHash && Date.now() - (this.finishedAt.get(key) ?? 0) < this.cooldownMs) return;
    const job = this.runSync(address, chainId, actionTag, txHash).finally(() => {
      this.inflight.delete(key);
      if (this.finishedAt.size > 20_000) this.finishedAt.clear();
      this.finishedAt.set(key, Date.now());
    });
    this.inflight.set(key, job);
    return job;
  }

  private async runSync(
    address: string,
    chainId: number,
    actionTag: LedgerSyncTag,
    txHash?: string
  ): Promise<void> {
    // 1. Load chain row with its ChainContract children
    const chain = await this.repo.findChainWithContracts(chainId);
    if (!chain?.isActive) {
      this.logger.warn(`[Sync] Active chain ${chainId} not found in DB — skipping sync`);
      return;
    }

    // 2. Load SmartAccount row
    const account = await this.repo.findSmartAccount(address, chainId);
    if (!account) {
      this.logger.warn(`[Sync] SmartAccount ${address} on chain ${chainId} not found — skipping`);
      return;
    }

    // 3. Resolve contracts from ChainContract rows (keyed by `key` column)
    const contractMap = Object.fromEntries(
      chain.contracts.map((c) => [c.key.toLowerCase(), c.address])
    );
    const contracts = {
      usdcToken:  contractMap["usdctoken"]  || contractMap["usdc_token"] || undefined,
      paymaster:  contractMap["paymaster"]  || undefined,
      aavePool:   contractMap["aavepool"]   || contractMap["aave_pool"]  || undefined,
      priceFeed:  contractMap["pricefeed"]  || contractMap["price_feed"] || undefined,
    };

    // Agent permissions live in the canonical SmartSessions module (same address on every chain).
    const sessionKeyValidator = ss.ADDRESSES.SMART_SESSIONS;

    this.logger.log(
      `[Sync] ${actionTag} for ${address} on chain ${chainId}${txHash ? ` (tx: ${txHash})` : ""}`
    );

    // 4. Dispatch to ChainReader — isolated RPC calls per tag
    const { ledger, market } = await this.chainReader.resolve(
      actionTag,
      chain.rpcUrl,
      address,
      sessionKeyValidator,
      contracts
    );

    // 5. Write ledger patch (only fields returned by this action tag)
    if (Object.keys(ledger).length > 0) {
      await this.repo.updateLedger(account.id, ledger);
    }

    // 6. Write market data patch (only for MARKET_PRICES and FULL_SYNC)
    if (Object.keys(market).length > 0) {
      await this.repo.upsertChainMarketData(chainId, market);
    }

    this.logger.log(`[Sync] ${actionTag} complete for ${address}`);
  }

  async syncAccountTags(
    address: string,
    chainId: number,
    actionTags: readonly ActionTagType[],
    txHash?: string
  ): Promise<void> {
    const resourceTags = expandActionTags(actionTags);
    await Promise.all(resourceTags.map((tag) => this.syncAccount(address, chainId, tag, txHash)));
  }
}

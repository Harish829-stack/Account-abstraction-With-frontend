import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import * as ss from "@aa/smart-sessions";
import { AccountsRepository } from "../accounts/accounts.repository";
import { ChainReaderService, type ChainContracts, type LedgerSyncTag } from "../common/chain-reader";
import { ActionTag, RESOURCE_TAGS, expandActionTags, type ActionTag as ActionTagType, type ResourceTag } from "../common/action-tags";
import { LogThrottle, throttled } from "../common/log-throttle";
import { EventBus } from "../events/event-bus";

export const VALID_ACTION_TAGS = new Set<ActionTagType>(Object.values(ActionTag));

const sleep = (ms: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

interface Deferred { promise: Promise<void>; resolve: () => void }
const defer = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

/** Work waiting for one account on one chain. Every trigger for the account lands here and is answered by one read. */
interface Slot {
  address: string;
  chainId: number;
  wants: Set<ResourceTag>;
  txHashes: Set<string>;
  /** The round that has not started reading yet. Callers wait for the round that includes their request. */
  pending?: Deferred;
  running: boolean;
  lastFinish: number;
}

/**
 * Ledger sync with one rule: however many triggers arrive (browser, webhook, receipt tracker, agent action), an
 * account is read at most once per cooldown window, and the read is a single batched call.
 *
 *  - Triggers that arrive within a few milliseconds of each other, while a read is running, or inside the cooldown are
 *    merged into ONE read (trailing edge), so the last event is never dropped and a flood of triggers costs one read.
 *  - A transaction hash is a hint ("the chain must be at least at this block"), not a way around the cooldown.
 *  - Writes are guarded by block number, so a lagging node cannot overwrite newer balances.
 */
@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);
  private readonly slots = new Map<string, Slot>();
  private readonly failures = new LogThrottle();
  private readonly chainCache = new Map<number, { at: number; value: Awaited<ReturnType<AccountsRepository["findChainWithContracts"]>> }>();

  private readonly cooldownMs = Number(process.env.ACCOUNT_SYNC_COOLDOWN_MS) >= 0 && process.env.ACCOUNT_SYNC_COOLDOWN_MS !== undefined
    ? Number(process.env.ACCOUNT_SYNC_COOLDOWN_MS) : 3_000;
  /** Triggers arriving within this window of the first one (webhook + receipt + browser at the same moment) share one read. */
  private readonly debounceMs = Number(process.env.SYNC_DEBOUNCE_MS) >= 0 && process.env.SYNC_DEBOUNCE_MS !== undefined
    ? Number(process.env.SYNC_DEBOUNCE_MS) : 50;
  private readonly chainCacheMs = Number(process.env.SYNC_CHAIN_CACHE_MS) >= 0 && process.env.SYNC_CHAIN_CACHE_MS !== undefined
    ? Number(process.env.SYNC_CHAIN_CACHE_MS) : 30_000;
  /** After a transaction, how often to re-read when the node is still behind the block that contains it. */
  private readonly lagRetries = Number(process.env.SYNC_LAG_RETRIES) >= 0 && process.env.SYNC_LAG_RETRIES !== undefined ? Number(process.env.SYNC_LAG_RETRIES) : 3;
  private readonly lagDelayMs = Number(process.env.SYNC_LAG_DELAY_MS) >= 0 && process.env.SYNC_LAG_DELAY_MS !== undefined ? Number(process.env.SYNC_LAG_DELAY_MS) : 1_500;

  constructor(
    private readonly repo: AccountsRepository,
    private readonly chainReader: ChainReaderService,
    @Optional() @Inject(EventBus) private readonly bus?: EventBus
  ) {}

  /** Refreshes the cached ledger for one tag (or FULL_SYNC). Resolves once a read that started after this call finished. */
  async syncAccount(address: string, chainId: number, actionTag: LedgerSyncTag, txHash?: string): Promise<void> {
    const resources: readonly ResourceTag[] = actionTag === "FULL_SYNC" ? RESOURCE_TAGS : [actionTag];
    return this.request(address, chainId, resources, txHash);
  }

  /** All tags are merged into one read (a full sync used to be seven separate syncs). */
  async syncAccountTags(
    address: string,
    chainId: number,
    actionTags: readonly ActionTagType[],
    txHash?: string
  ): Promise<void> {
    return this.request(address, chainId, expandActionTags(actionTags), txHash);
  }

  private request(address: string, chainId: number, resources: readonly ResourceTag[], txHash?: string): Promise<void> {
    if (resources.length === 0) return Promise.resolve();
    const key = `${chainId}|${address.toLowerCase()}`;
    let slot = this.slots.get(key);
    if (!slot) {
      this.prune();
      slot = { address, chainId, wants: new Set(), txHashes: new Set(), running: false, lastFinish: 0 };
      this.slots.set(key, slot);
    }
    for (const resource of resources) slot.wants.add(resource);
    if (txHash && slot.txHashes.size < 8) slot.txHashes.add(txHash.toLowerCase());
    slot.pending ??= defer();
    const mine = slot.pending.promise;
    if (!slot.running) {
      slot.running = true;
      void this.loop(slot);
    }
    return mine;
  }

  /** Runs rounds until nothing is waiting. Never throws: a failed read leaves the cached values as they are. */
  private async loop(slot: Slot): Promise<void> {
    try {
      while (slot.pending) {
        const wait = Math.max(slot.lastFinish + this.cooldownMs - Date.now(), this.debounceMs);
        if (wait > 0) await sleep(wait);
        const round = slot.pending;
        slot.pending = undefined;
        const resources = new Set(slot.wants);
        const txHashes = [...slot.txHashes];
        slot.wants.clear();
        slot.txHashes.clear();
        try {
          await this.runSync(slot.address, slot.chainId, resources, txHashes);
        } catch (err) {
          throttled(this.failures, `sync:${slot.chainId}`, `[Sync] chain ${slot.chainId} read failed: ${(err as Error).message}`, (line) => this.logger.warn(line));
        }
        slot.lastFinish = Date.now();
        round?.resolve();
      }
    } finally {
      // Same synchronous step as the loop condition above: a request can never be left waiting on a stopped loop.
      slot.running = false;
    }
  }

  private async getChain(chainId: number) {
    const cached = this.chainCache.get(chainId);
    if (cached && Date.now() - cached.at < this.chainCacheMs) return cached.value;
    const value = await this.repo.findChainWithContracts(chainId);
    if (this.chainCache.size > 200) this.chainCache.clear();
    this.chainCache.set(chainId, { at: Date.now(), value });
    return value;
  }

  private prune(): void {
    if (this.slots.size < 2_000) return;
    const cutoff = Date.now() - 60_000;
    for (const [key, slot] of this.slots) if (!slot.running && !slot.pending && slot.lastFinish < cutoff) this.slots.delete(key);
  }

  private async runSync(address: string, chainId: number, resources: ReadonlySet<ResourceTag>, txHashes: readonly string[]): Promise<void> {
    const chain = await this.getChain(chainId);
    if (!chain?.isActive) {
      this.logger.warn(`[Sync] Active chain ${chainId} not found in DB — skipping sync`);
      return;
    }
    const account = await this.repo.findSmartAccount(address, chainId);
    if (!account) {
      this.logger.warn(`[Sync] SmartAccount ${address} on chain ${chainId} not found — skipping`);
      return;
    }

    const contractMap = Object.fromEntries(chain.contracts.map((c) => [c.key.toLowerCase(), c.address]));
    const contracts: ChainContracts = {
      usdcToken: contractMap["usdctoken"] || contractMap["usdc_token"] || undefined,
      paymaster: contractMap["paymaster"] || undefined,
      aavePool: contractMap["aavepool"] || contractMap["aave_pool"] || undefined,
      priceFeed: contractMap["pricefeed"] || contractMap["price_feed"] || undefined,
    };
    // Agent permissions live in the canonical SmartSessions module (same address on every chain).
    const validator = ss.ADDRESSES.SMART_SESSIONS;
    this.logger.debug(`[Sync] ${[...resources].join(",")} for ${address} on chain ${chainId}${txHashes.length ? ` (tx: ${txHashes.join(",")})` : ""}`);

    // A transaction we know the block of: the answer must come from at least that block, or it would show the
    // balance from before the transaction (a node behind the one that served the receipt).
    let needBlock = 0;
    for (const hash of txHashes) {
      const confirmed = await this.repo.findConfirmedBlockByTx(chainId, hash).catch(() => undefined);
      if (confirmed && confirmed > needBlock) needBlock = confirmed;
    }

    let read = await this.chainReader.readResources(chain.rpcUrl, address, validator, contracts, resources);
    for (let attempt = 0; attempt < this.lagRetries && needBlock > 0 && read.block !== undefined && read.block < needBlock; attempt++) {
      await sleep(this.lagDelayMs);
      read = await this.chainReader.readResources(chain.rpcUrl, address, validator, contracts, resources);
    }
    const behind = needBlock > 0 && read.block !== undefined && read.block < needBlock;

    if (behind) {
      // Keep the old values rather than store a pre-transaction balance; the next trigger or the interval repairs it.
      this.logger.warn(`[Sync] chain ${chainId} node is at block ${read.block}, transaction is in block ${needBlock}: ledger left unchanged`);
    } else if (Object.keys(read.ledger).length > 0) {
      const result = await this.repo.updateLedgerGuarded(account.id, read.ledger, read.block);
      if (result.skipped.length > 0) this.logger.debug(`[Sync] ${address}: kept newer values for ${result.skipped.join(",")}`);
      // Push only real changes: a re-read that found the same numbers is not news and must not wake every client.
      if ((result.changed ?? []).length > 0 && this.bus) {
        void this.bus.publish({ type: "balance.changed", chainId, account: address, owner: account.ownerEoa, changed: result.changed, source: "sync" }).catch(() => undefined);
      }
    }
    if (Object.keys(read.market).length > 0) {
      const before = this.bus ? await this.repo.getChainMarketData?.(chainId).catch(() => null) : null;
      await this.repo.upsertChainMarketData(chainId, read.market);
      const changed = (["ethPriceUsd", "usdcPriceUsd", "aaveApyBps", "aaveLiquidity"] as const)
        .filter((field) => read.market[field] !== undefined && String(read.market[field]) !== String((before as Record<string, unknown> | null)?.[field]));
      if (this.bus && changed.length > 0) {
        void this.bus.publish({ type: "market.changed", chainId, account: "market", changed, source: "sync" }).catch(() => undefined);
      }
    }
  }
}

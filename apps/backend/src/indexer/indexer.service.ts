import { runsBackgroundWork } from "../common/process-role";
import * as ss from "@aa/smart-sessions";
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import type { Chain, SmartAccount } from "@prisma/client";
import { getRpcGateway } from "../common/rpc";
import { LeaseLock } from "../common/lease-lock";
import { webhookPath } from "../common/webhook-path";
import { EventBus } from "../events/event-bus";
import { isWebhookIngestEnabled } from "../webhooks/webhook.config";
import { IndexerRepository } from "./indexer.repository";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
import type { CatchUpReport, IndexerPollSummary, RpcLog, ScanRangeResult } from "./indexer.types";

const USER_OPERATION_EVENT_TOPIC = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const HASH_TOPIC = /^0x[0-9a-f]{64}$/i;

@Injectable()
export class IndexerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IndexerService.name);
  private readonly enabled = process.env.USEROP_INDEXER_ENABLED !== "false" && runsBackgroundWork();
  /**
   * With webhooks on and reachable, the poll is only the safety net (webhooks cover zero-value UserOperations poorly and
   * can be dropped), so it runs on the slower backup interval. While the webhook URL does not answer (see
   * WebhookHealthService) no delivery can arrive, so the poll goes back to the fast interval until it does.
   */
  private readonly webhooksOn = isWebhookIngestEnabled();
  private readonly fastIntervalMs = this.readPositiveEnv("USEROP_INDEXER_POLL_INTERVAL_MS", 30_000);
  private readonly backupIntervalMs = this.readPositiveEnv("USEROP_INDEXER_BACKUP_POLL_INTERVAL_MS", 120_000);
  /** How often the timer ticks; whether a tick polls depends on the webhook path (see tick()). */
  private readonly intervalMs = this.webhooksOn ? Math.min(this.fastIntervalMs, this.backupIntervalMs) : this.fastIntervalMs;
  private lastPollAt = 0;
  private readonly confirmations = this.readPositiveEnv("USEROP_INDEXER_CONFIRMATIONS", 2);
  /** Window per scan step. The gateway splits further if a provider caps it lower. */
  private readonly blockRange = this.readPositiveEnv("USEROP_INDEXER_BLOCK_RANGE", 500);
  private readonly startLookback = this.readPositiveEnv("USEROP_INDEXER_START_LOOKBACK_BLOCKS", 300);
  /** Blocks re-read behind the checkpoint every poll so a shallow reorg cannot hide an event. */
  private readonly reorgOverlap = this.readNonNegativeEnv("USEROP_INDEXER_REORG_OVERLAP_BLOCKS", 6);
  /** Catch-up ceiling per chain per poll, so a long outage cannot starve the other chains. */
  private readonly maxBlocksPerPoll = this.readPositiveEnv("USEROP_INDEXER_MAX_BLOCKS_PER_POLL", 5_000);
  /** Smart accounts per eth_getLogs request (one OR-ed topic filter instead of one request per account). */
  private readonly accountsPerQuery = this.readPositiveEnv("USEROP_INDEXER_ACCOUNTS_PER_QUERY", 50);
  private interval: NodeJS.Timeout | undefined;
  private isIndexing = false;
  private entryPointAddress: string | undefined;

  /** Lease per chain: the poll, the catch-up job and other instances never index the same chain at once. */
  private readonly leaseMs = this.readPositiveEnv("USEROP_INDEXER_LEASE_MS", 10 * 60_000);
  /** Catch-up: blocks behind the checkpoint re-read on each run to repair anything a lagging node hid. */
  private readonly verifyWindow = this.readNonNegativeEnv("USEROP_INDEXER_VERIFY_WINDOW_BLOCKS", 600);

  constructor(
    private readonly indexerRepository: IndexerRepository,
    @Optional() private readonly lease?: LeaseLock,
    @Optional() @Inject(EventBus) private readonly events?: EventBus
  ) {}

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log("UserOperation indexer disabled");
      return;
    }

    this.logger.log(this.webhooksOn
      ? `UserOperation indexer running every ${this.backupIntervalMs}ms while webhooks are reachable, every ${this.fastIntervalMs}ms otherwise`
      : `UserOperation indexer running every ${this.fastIntervalMs}ms`);
    void this.pollOnce();
    this.interval = setInterval(() => this.tick(), this.intervalMs);
  }

  private tick(): void {
    // Small slack so timer jitter does not skip a whole backup interval.
    if (this.webhooksOn && webhookPath.reachable && Date.now() - this.lastPollAt < this.backupIntervalMs - 1_000) return;
    void this.pollOnce();
  }

  onModuleDestroy(): void {
    if (this.interval) clearInterval(this.interval);
  }

  async pollOnce(): Promise<IndexerPollSummary> {
    const summary: IndexerPollSummary = {
      scannedChains: 0,
      scannedAccounts: 0,
      scannedLogs: 0,
      indexedOps: 0,
      errors: 0,
      skippedLogs: 0
    };
    if (this.isIndexing) return summary;
    if (!getDependencyGate().allow("db")) return summary;

    this.isIndexing = true;
    this.lastPollAt = Date.now();
    try {
      const entryPoint = await this.getEntryPointAddress();
      if (!entryPoint) {
        this.logger.warn("Skipping indexer: ENTRY_POINT is not configured");
        return summary;
      }

      const chains = await this.indexerRepository.listIndexableChains();
      getDependencyGate().success("db");
      for (const chain of chains) {
        summary.scannedChains += 1;
        try {
          await this.withChainLease(chain.chainId, () => this.indexChain(chain, entryPoint, summary));
        } catch (error) {
          summary.errors += 1;
          await this.indexerRepository.updateChainSync(chain.chainId, {
            lastSyncError: (error as Error).message.slice(0, 512)
          }).catch(() => undefined);
          this.logger.warn(`Indexer failed for chain ${chain.chainId}: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      // A database outage trips the shared gate so every worker backs off together; anything else is logged once.
      if (isInfraError(error)) getDependencyGate().failure("db", error);
      summary.errors += 1;
      this.logger.warn(`Indexer poll failed: ${(error as Error).message}`);
    } finally {
      this.isIndexing = false;
    }

    return summary;
  }

  /**
   * Targeted scan used by webhook hints and manual repair. Never moves the chain checkpoint: the regular poll
   * still owns "everything up to here is indexed", so a hint can only add information, not hide a gap.
   */
  async scanRange(chainId: number, fromBlock: number, toBlock: number, addresses?: string[]): Promise<ScanRangeResult> {
    const chain = await this.indexerRepository.findChain(chainId);
    if (!chain || !chain.isActive || !chain.rpcUrl) return { status: "skipped", indexedOps: 0, reason: "chain not indexable" };

    let accounts = await this.indexerRepository.listSmartAccounts(chain.chainId);
    if (addresses?.length) {
      const wanted = new Set(addresses.map((address) => address.toLowerCase()));
      accounts = accounts.filter((account) => wanted.has(account.address.toLowerCase()));
    }
    if (accounts.length === 0) return { status: "skipped", indexedOps: 0, reason: "no matching smart accounts" };

    const entryPoint = await this.getEntryPointAddress();
    if (!entryPoint) return { status: "skipped", indexedOps: 0, reason: "entry point not configured" };

    const safeBlock = await this.safeBlock(chain);
    if (safeBlock === undefined) return { status: "deferred", indexedOps: 0, reason: "head unknown" };
    if (fromBlock > safeBlock) return { status: "deferred", indexedOps: 0, reason: "block not confirmed yet", safeBlock };

    const summary = this.emptySummary();
    await this.scanWindows(chain, accounts, entryPoint, Math.max(0, fromBlock), Math.min(toBlock, safeBlock), summary);
    return {
      status: toBlock > safeBlock ? "deferred" : "scanned",
      indexedOps: summary.indexedOps,
      reason: toBlock > safeBlock ? "part of the range is not confirmed yet" : undefined,
      safeBlock
    };
  }

  private async indexChain(chain: Chain, entryPoint: string, summary: IndexerPollSummary): Promise<{ indexedTo: number | null; target: number | null }> {
    const accounts = await this.indexerRepository.listSmartAccounts(chain.chainId);
    summary.scannedAccounts += accounts.length;
    if (accounts.length === 0) {
      await this.indexerRepository.updateChainSync(chain.chainId, { lastSyncError: null });
      return { indexedTo: chain.lastIndexedBlock, target: null };
    }

    const targetBlock = await this.safeBlock(chain);
    if (targetBlock === undefined) return { indexedTo: chain.lastIndexedBlock, target: null };

    const checkpoint = chain.lastIndexedBlock;
    // Start a little behind the checkpoint to re-read blocks that could still have been reorganised.
    let fromBlock = checkpoint === null
      ? Math.max(0, targetBlock - this.startLookback)
      : Math.max(0, checkpoint + 1 - this.reorgOverlap);
    if (fromBlock > targetBlock) {
      await this.indexerRepository.updateChainSync(chain.chainId, { lastSyncError: null });
      return { indexedTo: checkpoint, target: targetBlock };
    }

    const stopBlock = Math.min(targetBlock, fromBlock + this.maxBlocksPerPoll - 1);
    let highest = checkpoint ?? -1;
    while (fromBlock <= stopBlock) {
      const toBlock = Math.min(stopBlock, fromBlock + this.blockRange - 1);
      await this.scanWindows(chain, accounts, entryPoint, fromBlock, toBlock, summary);
      // Checkpoints only move forward, and only after every log in the window was stored.
      highest = Math.max(highest, toBlock);
      await this.indexerRepository.updateChainSync(chain.chainId, { lastIndexedBlock: highest, lastSyncError: null });
      fromBlock = toBlock + 1;
    }
    if (stopBlock < targetBlock) {
      this.logger.log(`Chain ${chain.chainId} catching up: indexed to ${stopBlock}, head is ${targetBlock}`);
    }
    return { indexedTo: highest, target: targetBlock };
  }

  /**
   * Catch-up job (startup and a slow timer). For each chain:
   *  1. keeps indexing from the saved checkpoint until it reaches the safe head or the time budget runs out
   *     (the regular poll only does one capped step per interval, so a long outage would take many intervals), and
   *  2. re-reads a window behind the checkpoint ("verify sweep") to repair events a lagging node or a dropped
   *     webhook could have hidden. The sweep never moves the checkpoint and its writes are idempotent.
   */
  async catchUp(budgetMs = 120_000): Promise<CatchUpReport[]> {
    const reports: CatchUpReport[] = [];
    const entryPoint = await this.getEntryPointAddress();
    if (!entryPoint) return reports;
    const started = Date.now();
    for (const listed of await this.indexerRepository.listIndexableChains()) {
      const report: CatchUpReport = { chainId: listed.chainId, startedAt: listed.lastIndexedBlock, indexedTo: listed.lastIndexedBlock, target: null, rounds: 0, verified: null, indexedOps: 0, status: "ok" };
      reports.push(report);
      try {
        const outcome = await this.withChainLease(listed.chainId, async () => {
          const summary = this.emptySummary();
          let chain = listed;
          while (Date.now() - started < budgetMs) {
            report.rounds += 1;
            const progress = await this.indexChain(chain, entryPoint, summary);
            report.indexedTo = progress.indexedTo;
            report.target = progress.target;
            if (progress.target === null || progress.indexedTo === null || progress.indexedTo >= progress.target) break;
            const fresh = await this.indexerRepository.findChain(chain.chainId);
            if (!fresh) break;
            chain = fresh;
          }
          if (this.verifyWindow > 0 && report.indexedTo !== null) {
            const accounts = await this.indexerRepository.listSmartAccounts(listed.chainId);
            const to = report.indexedTo - this.reorgOverlap;
            const from = Math.max(0, to - this.verifyWindow + 1);
            if (accounts.length > 0 && to >= from) {
              await this.scanWindows(chain, accounts, entryPoint, from, to, summary);
              report.verified = { from, to };
            }
          }
          report.indexedOps = summary.indexedOps;
        });
        if (!outcome.ran) report.status = "busy";
        else if (report.target !== null && report.indexedTo !== null && report.indexedTo < report.target) report.status = "behind";
      } catch (error) {
        report.status = "error";
        report.error = (error as Error).message.slice(0, 200);
        this.logger.warn(`Catch-up failed for chain ${listed.chainId}: ${report.error}`);
      }
    }
    return reports;
  }

  private async withChainLease<T>(chainId: number, job: () => Promise<T>): Promise<{ ran: boolean; value?: T }> {
    if (!this.lease) return { ran: true, value: await job() };
    return this.lease.run(`indexer:chain:${chainId}`, this.leaseMs, job);
  }

  /** Newest block that is safe to index (head minus confirmations), after checking the endpoint is the right network. */
  private async safeBlock(chain: Chain): Promise<number | undefined> {
    const gateway = getRpcGateway();
    const reportedChain = await gateway.call<string>(chain.rpcUrl, "eth_chainId", []);
    if (reportedChain && Number(BigInt(reportedChain)) !== chain.chainId) {
      throw new Error(`RPC endpoint reports chain ${Number(BigInt(reportedChain))}, expected ${chain.chainId}`);
    }
    // Probe every member so the gateway knows each node's head and keeps log queries off nodes that lag behind.
    let latest = await gateway.probeHeads(chain.rpcUrl);
    if (latest === null) {
      const latestHex = await gateway.call<string>(chain.rpcUrl, "eth_blockNumber", []);
      if (!latestHex || !/^0x[0-9a-f]+$/i.test(latestHex)) return undefined;
      latest = Number(BigInt(latestHex));
    }
    const target = latest - this.confirmations;
    return target > 0 ? target : undefined;
  }

  private async scanWindows(
    chain: Chain,
    accounts: SmartAccount[],
    entryPoint: string,
    fromBlock: number,
    toBlock: number,
    summary: IndexerPollSummary
  ): Promise<void> {
    if (fromBlock > toBlock) return;
    const byTopic = new Map(accounts.map((account) => [this.padAddressTopic(account.address), account]));
    const topics = [...byTopic.keys()];
    for (let i = 0; i < topics.length; i += this.accountsPerQuery) {
      const batch = topics.slice(i, i + this.accountsPerQuery);
      const logs = await getRpcGateway().getLogs(chain.rpcUrl, {
        address: entryPoint,
        topics: [USER_OPERATION_EVENT_TOPIC, null, batch],
        fromBlock,
        toBlock
      }) as RpcLog[];
      summary.scannedLogs += logs.length;
      for (const log of logs) {
        const account = this.matchAccount(byTopic, log);
        if (!account || !this.isWellFormed(log)) {
          summary.skippedLogs = (summary.skippedLogs ?? 0) + 1;
          continue;
        }
        const result = await this.persistLog(chain, account, log);
        if (result.changed) {
          summary.indexedOps += 1;
          if (result.statusChanged) await this.publishIndexed(chain, account, log);
        }
      }
    }
  }

  private matchAccount(byTopic: Map<string, SmartAccount>, log: RpcLog): SmartAccount | undefined {
    const sender = log.topics?.[2];
    return sender ? byTopic.get(sender.toLowerCase()) : undefined;
  }

  private isWellFormed(log: RpcLog): boolean {
    return HASH_TOPIC.test(log.topics?.[1] || "")
      && /^0x[0-9a-f]+$/i.test(log.blockNumber || "")
      && /^0x[0-9a-f]{64}$/i.test(log.transactionHash || "")
      && typeof log.data === "string" && /^0x(?:[0-9a-f]{64})*$/i.test(log.data);
  }

  private async persistLog(chain: Chain, account: SmartAccount, log: RpcLog) {
    const success = this.parseSuccess(log.data);
    return this.indexerRepository.upsertIndexedUserOperation({
      hash: log.topics[1].toLowerCase(),
      smartAccountId: account.id,
      chainId: chain.chainId,
      status: success ? "confirmed" : "reverted",
      txHash: log.transactionHash,
      confirmedBlock: Number(BigInt(log.blockNumber)),
      receipt: {
        source: "entryPointIndexer",
        log,
        success
      }
    });
  }

  private async publishIndexed(chain: Chain, account: SmartAccount, log: RpcLog): Promise<void> {
    if (!this.events) return;
    const success = this.parseSuccess(log.data);
    await this.events.publish({
      type: success ? "userop.confirmed" : "userop.reverted",
      chainId: chain.chainId,
      account: account.address,
      owner: account.ownerEoa,
      userOpHash: log.topics[1],
      txHash: log.transactionHash,
      blockNumber: Number(BigInt(log.blockNumber)),
      source: "indexer"
    });
  }

  private async getEntryPointAddress(): Promise<string | undefined> {
    if (this.entryPointAddress) return this.entryPointAddress;
    // EntryPoint v0.7 is canonical for Nexus 1.3.3; never taken from a database row.
    this.entryPointAddress = ss.NEXUS.ENTRY_POINT_V07;
    return this.entryPointAddress;
  }

  private parseSuccess(data: string): boolean {
    const normalized = data.startsWith("0x") ? data.slice(2) : data;
    const successWord = normalized.slice(64, 128);
    if (!successWord) return true;
    return BigInt(`0x${successWord}`) !== 0n;
  }

  private padAddressTopic(address: string): string {
    return `0x${address.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
  }

  private emptySummary(): IndexerPollSummary {
    return { scannedChains: 0, scannedAccounts: 0, scannedLogs: 0, indexedOps: 0, errors: 0, skippedLogs: 0 };
  }

  private readPositiveEnv(name: string, fallback: number): number {
    const parsed = Number(process.env[name]);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  }

  private readNonNegativeEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
  }
}

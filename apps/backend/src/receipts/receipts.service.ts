import { runsBackgroundWork } from "../common/process-role";
import * as ss from "@aa/smart-sessions";
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import type { Chain, SmartAccount, UserOperation } from "@prisma/client";
import { getRpcGateway, sanitizeRpcMessage } from "../common/rpc";
import { parseUserOperationEventSuccess, USER_OPERATION_EVENT_TOPIC } from "../common/user-operation-event";
import { EventBus } from "../events/event-bus";
import { ReceiptsRepository } from "./receipts.repository";
import type { ReceiptPollSummary, UserOperationReceiptResult } from "./receipts.types";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
import { LogThrottle, throttled } from "../common/log-throttle";

type PendingUserOperation = UserOperation & { smartAccount: SmartAccount; chain: Chain };
type Outcome = "confirmed" | "reverted" | "dropped" | "pending";

/** Slow-block chains; everything else is assumed to be a ~2s L2 unless CHAIN_<id>_BLOCK_TIME_MS says otherwise. */
const DEFAULT_BLOCK_TIME_MS: Record<number, number> = { 1: 12_000, 11155111: 12_000, 17000: 12_000, 560048: 12_000 };
const HASH = /^0x[0-9a-fA-F]{64}$/;

export function backoffMs(attempt: number, baseMs: number, capMs: number, random = Math.random): number {
  const raw = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(raw * (0.8 + random() * 0.4));
}

function toBlockNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^0x[0-9a-fA-F]{1,16}$/.test(value)) return Number(BigInt(value));
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) return Number(value);
  return undefined;
}

/**
 * UserOperation tracker. Every pending operation ends in exactly one of: confirmed, reverted (failed on chain) or
 * dropped, within a bounded time:
 *   1. bundler receipt (fast path), else
 *   2. the EntryPoint UserOperationEvent, searched from roughly when the op was submitted (not a fixed 150 blocks), else
 *   3. bundler mempool lookup: still queued -> keep waiting (until the hard deadline), gone -> dropped after the soft deadline.
 * Checks back off per operation (stored in the row, so it survives restarts) and are leased, so several instances
 * can run this safely. One broken operation can no longer stall the batch: each is handled on its own.
 * "dropped" is not irreversible: if the op lands later, the indexer or this tracker records it as confirmed.
 */
@Injectable()
export class ReceiptsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReceiptsService.name);
  private readonly enabled = process.env.USEROP_RECEIPT_WORKER_ENABLED !== "false" && runsBackgroundWork();
  private readonly intervalMs = this.readPositiveEnv("USEROP_RECEIPT_POLL_INTERVAL_MS", 15_000);
  private readonly batchSize = this.readPositiveEnv("USEROP_RECEIPT_BATCH_SIZE", 25);
  /** Not in the bundler mempool and not on chain after this long: dropped. */
  private readonly staleMinutes = this.readPositiveEnv("USEROP_RECEIPT_STALE_MINUTES", 20);
  /** Absolute limit, even if the bundler still holds it or cannot be reached. */
  private readonly hardDeadlineMinutes = Math.max(this.readPositiveEnv("USEROP_RECEIPT_HARD_DEADLINE_MINUTES", 60), this.staleMinutes);
  private readonly fallbackBlocks = this.readPositiveEnv("USEROP_RECEIPT_FALLBACK_BLOCKS", 150);
  private readonly maxLookbackBlocks = this.readPositiveEnv("USEROP_RECEIPT_MAX_LOOKBACK_BLOCKS", 20_000);
  private readonly leaseMs = this.readPositiveEnv("USEROP_RECEIPT_LEASE_MS", 120_000);
  private interval: NodeJS.Timeout | undefined;
  private isPolling = false;
  private readonly pollFailures = new LogThrottle(30_000);

  constructor(
    private readonly receiptsRepository: ReceiptsRepository,
    @Inject(EventBus) private readonly events: EventBus
  ) {}

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log("UserOperation receipt worker disabled");
      return;
    }
    this.logger.log(`UserOperation receipt worker running every ${this.intervalMs}ms`);
    void this.pollOnce();
    this.interval = setInterval(() => void this.pollOnce(), this.intervalMs);
  }

  onModuleDestroy(): void {
    if (this.interval) clearInterval(this.interval);
  }

  async pollOnce(now = new Date()): Promise<ReceiptPollSummary> {
    const summary: ReceiptPollSummary = { scanned: 0, confirmed: 0, reverted: 0, dropped: 0, pending: 0 };
    if (this.isPolling) return summary;
    if (!getDependencyGate().allow("db")) return summary;

    this.isPolling = true;
    try {
      const ops = await this.receiptsRepository.listDue(this.batchSize, now);
      getDependencyGate().success("db");
      this.pollFailures.reset("poll");
      for (const op of ops) {
        if (!(await this.receiptsRepository.lease(op.hash, this.leaseMs, now).catch(() => false))) continue;
        summary.scanned += 1;
        try {
          summary[await this.reconcileOperation(op, now)] += 1;
        } catch (error) {
          // Isolate failures: reschedule this one and carry on with the rest of the batch.
          const message = sanitizeRpcMessage((error as Error)?.message || "tracking failed", 200);
          this.logger.warn(`Tracking ${op.hash} failed: ${message}`);
          await this.receiptsRepository.reschedule(op.hash, new Date(now.getTime() + backoffMs(op.trackAttempts, 15_000, 5 * 60_000)), message).catch(() => undefined);
          summary.pending += 1;
        }
      }
    } catch (error) {
      if (isInfraError(error)) getDependencyGate().failure("db", error);
      throttled(this.pollFailures, "poll", `Receipt poll failed: ${(error as Error).message}`, (line) => this.logger.warn(line));
    } finally {
      this.isPolling = false;
    }
    return summary;
  }

  private async reconcileOperation(op: PendingUserOperation, now: Date): Promise<Outcome> {
    const ageMs = now.getTime() - op.createdAt.getTime();
    const problems: string[] = [];

    const bundlerReceipt = await this.getBundlerReceipt(op).catch((error) => {
      problems.push(`bundler receipt: ${sanitizeRpcMessage((error as Error).message, 120)}`);
      return null;
    });
    if (bundlerReceipt) return this.settle(op, bundlerReceipt);

    let logsChecked = true;
    const logReceipt = await this.getEntryPointLogReceipt(op, ageMs).catch((error) => {
      logsChecked = false;
      problems.push(`entrypoint logs: ${sanitizeRpcMessage((error as Error).message, 120)}`);
      return null;
    });
    if (logReceipt) return this.settle(op, logReceipt);

    let mempool: "queued" | "absent" | "unknown" = "unknown";
    if (op.chain.bundlerUrl) {
      mempool = await getRpcGateway().call<{ blockNumber?: unknown } | null>(op.chain.bundlerUrl, "eth_getUserOperationByHash", [op.hash])
        .then((found) => (found ? "queued" : "absent"))
        .catch((error) => {
          problems.push(`bundler lookup: ${sanitizeRpcMessage((error as Error).message, 120)}`);
          return "unknown" as const;
        });
    }

    const minutes = Math.floor(ageMs / 60_000);
    if (ageMs >= this.hardDeadlineMinutes * 60_000) {
      const reason = mempool === "queued"
        ? `still not mined after ${minutes} min (bundler still holds it)`
        : problems.length > 0
          ? `could not be confirmed within ${minutes} min (${problems.join("; ")})`
          : `not found in the bundler or on chain after ${minutes} min`;
      return this.drop(op, reason);
    }
    if (ageMs >= this.staleMinutes * 60_000 && mempool === "absent" && logsChecked) {
      return this.drop(op, `not in the bundler mempool and not on chain after ${minutes} min`);
    }

    const next = new Date(now.getTime() + backoffMs(op.trackAttempts, 10_000, 5 * 60_000));
    await this.receiptsRepository.reschedule(op.hash, next, problems.length > 0 ? problems.join("; ") : null);
    return "pending";
  }

  private async settle(op: PendingUserOperation, result: UserOperationReceiptResult): Promise<Outcome> {
    const status = result.success === false ? "reverted" : "confirmed";
    const txHash = typeof result.receipt?.transactionHash === "string" && HASH.test(result.receipt.transactionHash) ? result.receipt.transactionHash : undefined;
    const confirmedBlock = toBlockNumber(result.receipt?.blockNumber);
    const changed = await this.receiptsRepository.settle({ hash: op.hash, status, txHash, confirmedBlock, receipt: result });
    if (changed) {
      await this.events.publish({
        type: status === "confirmed" ? "userop.confirmed" : "userop.reverted",
        chainId: op.chainId, account: op.smartAccount.address, owner: op.smartAccount.ownerEoa,
        userOpHash: op.hash, txHash, blockNumber: confirmedBlock, source: "receipt-tracker"
      });
    }
    return status;
  }

  private async drop(op: PendingUserOperation, reason: string): Promise<Outcome> {
    if (await this.receiptsRepository.drop(op.hash, reason)) {
      this.logger.log(`UserOperation ${op.hash} dropped: ${reason}`);
      await this.events.publish({
        type: "userop.dropped", chainId: op.chainId, account: op.smartAccount.address, owner: op.smartAccount.ownerEoa,
        userOpHash: op.hash, reason, source: "receipt-tracker"
      });
    }
    return "dropped";
  }

  private async getBundlerReceipt(op: PendingUserOperation): Promise<UserOperationReceiptResult | null> {
    if (!op.chain.bundlerUrl) return null;
    const result = await getRpcGateway().call<UserOperationReceiptResult | null>(op.chain.bundlerUrl, "eth_getUserOperationReceipt", [op.hash], { timeoutMs: 10_000 });
    return result && typeof result === "object" ? result : null;
  }

  /** Searches the EntryPoint logs from about when the operation was created, sized by the chain's block time. */
  private async getEntryPointLogReceipt(op: PendingUserOperation, ageMs: number): Promise<UserOperationReceiptResult | null> {
    if (!op.chain.rpcUrl) return null;
    const gateway = getRpcGateway();
    const latestHex = await gateway.call<string>(op.chain.rpcUrl, "eth_blockNumber", []);
    if (!latestHex || !/^0x[0-9a-fA-F]+$/.test(latestHex)) return null;
    const latest = Number(BigInt(latestHex));
    const blockTime = this.blockTimeMs(op.chainId);
    const lookback = Math.min(this.maxLookbackBlocks, Math.max(this.fallbackBlocks, Math.ceil(ageMs / blockTime) + 64));
    const logs = await gateway.getLogs(op.chain.rpcUrl, {
      address: ss.NEXUS.ENTRY_POINT_V07,
      topics: [USER_OPERATION_EVENT_TOPIC, op.hash.toLowerCase()],
      fromBlock: Math.max(0, latest - lookback),
      toBlock: latest
    });
    const log = logs[logs.length - 1];
    if (!log || typeof log.data !== "string") return null;
    return {
      success: parseUserOperationEventSuccess(log.data),
      receipt: { transactionHash: log.transactionHash, blockNumber: log.blockNumber },
      source: "entryPointLog"
    };
  }

  private blockTimeMs(chainId: number): number {
    const configured = Number(process.env[`CHAIN_${chainId}_BLOCK_TIME_MS`]);
    if (Number.isFinite(configured) && configured > 0) return configured;
    return DEFAULT_BLOCK_TIME_MS[chainId] ?? 2_000;
  }

  private readPositiveEnv(name: string, fallback: number): number {
    const parsed = Number(process.env[name]);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  }
}

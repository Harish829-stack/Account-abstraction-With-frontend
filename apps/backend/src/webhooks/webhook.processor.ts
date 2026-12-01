import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { IndexerService } from "../indexer/indexer.service";
import { sanitizeRpcMessage } from "../common/rpc";
import { loadWebhookConfig, type WebhookConfig } from "./webhook.config";
import { WebhookRepository } from "./webhook.repository";

interface ClaimedEvent {
  id: number;
  attempts: number;
  chainId: number | null;
  hintFromBlock: number | null;
  hintToBlock: number | null;
  hintAddresses: unknown;
}

export interface ProcessSummary {
  claimed: number;
  done: number;
  deferred: number;
  failed: number;
}

const HOUR_MS = 60 * 60_000;

/** Exponential backoff with jitter, capped, so a long outage does not turn into a retry storm. */
export function backoffMs(attempt: number, baseMs: number, capMs: number, random = Math.random): number {
  const raw = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.75 + random() * 0.5));
}

/**
 * Turns stored webhook events into targeted indexer scans. A webhook is only a hint ("something happened near
 * block N for this address"). Failing to act on one is never data loss, because the indexer's own poll keeps
 * walking every block; that is why giving up after a few attempts is safe.
 */
@Injectable()
export class WebhookProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookProcessor.name);
  private readonly config: WebhookConfig = loadWebhookConfig();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastPurgeAt = 0;

  constructor(
    private readonly repository: WebhookRepository,
    private readonly indexer: IndexerService
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled) return;
    this.logger.log(`Webhook worker running every ${this.config.pollIntervalMs}ms`);
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.processDue();
      await this.purgeOld();
    } catch (error) {
      this.logger.warn(`Webhook worker tick failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async processDue(now = new Date()): Promise<ProcessSummary> {
    const summary: ProcessSummary = { claimed: 0, done: 0, deferred: 0, failed: 0 };
    const events = await this.repository.claimDue(this.config.batchSize, this.config.leaseMs, now);
    summary.claimed = events.length;
    for (const event of events) {
      try {
        const outcome = await this.handle(event);
        if (outcome.kind === "done") {
          await this.repository.markDone(event.id, outcome.note);
          summary.done += 1;
        } else if (event.attempts >= this.config.maxAttempts) {
          // Out of attempts. Safe to stop: the poller indexes these blocks regardless.
          await this.repository.markFailed(event.id, outcome.reason);
          summary.failed += 1;
        } else {
          await this.repository.reschedule(event.id, new Date(Date.now() + backoffMs(event.attempts, 4_000, 5 * 60_000)), outcome.reason);
          summary.deferred += 1;
        }
      } catch (error) {
        const reason = sanitizeRpcMessage((error as Error).message || "processing failed", 300);
        this.logger.warn(`Webhook event ${event.id} failed (attempt ${event.attempts}): ${reason}`);
        if (event.attempts >= this.config.maxAttempts) {
          await this.repository.markFailed(event.id, reason).catch(() => undefined);
          summary.failed += 1;
        } else {
          await this.repository.reschedule(event.id, new Date(Date.now() + backoffMs(event.attempts, 2_000, 5 * 60_000)), reason).catch(() => undefined);
          summary.deferred += 1;
        }
      }
    }
    return summary;
  }

  private async handle(event: ClaimedEvent): Promise<{ kind: "done"; note?: string } | { kind: "retry"; reason: string }> {
    if (event.chainId === null) return { kind: "done", note: "no chain mapping; left to the backup poll" };
    if (event.hintFromBlock === null || event.hintToBlock === null) return { kind: "done", note: "no block hint; left to the backup poll" };
    if (!(await this.repository.chainExists(event.chainId))) return { kind: "done", note: "chain not active here" };

    const pad = this.config.hintPaddingBlocks;
    const addresses = Array.isArray(event.hintAddresses)
      ? event.hintAddresses.filter((value): value is string => typeof value === "string")
      : undefined;
    const result = await this.indexer.scanRange(
      event.chainId,
      Math.max(0, event.hintFromBlock - pad),
      event.hintToBlock + pad,
      addresses
    );
    if (result.status === "deferred") return { kind: "retry", reason: result.reason || "waiting for confirmations" };
    return { kind: "done", note: result.status === "skipped" ? result.reason : undefined };
  }

  private async purgeOld(): Promise<void> {
    if (Date.now() - this.lastPurgeAt < HOUR_MS) return;
    this.lastPurgeAt = Date.now();
    const before = new Date(Date.now() - this.config.retentionDays * 24 * HOUR_MS);
    const result = await this.repository.purgeBefore(before);
    if (result.count > 0) this.logger.log(`Purged ${result.count} old webhook events`);
  }
}

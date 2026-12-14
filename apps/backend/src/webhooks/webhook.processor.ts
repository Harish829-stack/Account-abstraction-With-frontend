import { runsBackgroundWork } from "../common/process-role";
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { IndexerService } from "../indexer/indexer.service";
import { sanitizeRpcMessage } from "../common/rpc";
import { WebhookAccountRefresher } from "./webhook-account-refresher.service";
import { WebhookRegistryRepository } from "./webhook-registry.repository";
import { loadWebhookConfig, type WebhookConfig } from "./webhook.config";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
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
 * Turns stored webhook events into work: a targeted UserOperation scan of the hinted blocks, then a refresh of the
 * touched accounts' balances and session state from chain. A webhook is only a hint ("something happened near
 * block N for this address"). Failing to act on one is never data loss, because the indexer's own poll keeps
 * walking every block and every account is refreshed again by the safety paths; that is why giving up after a few
 * attempts is safe.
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
    private readonly indexer: IndexerService,
    private readonly registry: WebhookRegistryRepository,
    private readonly refresher: WebhookAccountRefresher
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled || !runsBackgroundWork()) return;
    this.logger.log(`Webhook worker running every ${this.config.pollIntervalMs}ms`);
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    // Postgres down: skip the tick entirely until the shared gate lets a probe through.
    if (!getDependencyGate().allow("db")) return;
    this.running = true;
    try {
      await this.processDue();
      await this.purgeOld();
      getDependencyGate().success("db");
    } catch (error) {
      if (isInfraError(error)) getDependencyGate().failure("db", error);
      else getDependencyGate().success("db");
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
    if (!(await this.repository.chainExists(event.chainId))) return { kind: "done", note: "chain not active here" };

    const addresses = Array.isArray(event.hintAddresses)
      ? event.hintAddresses.filter((value): value is string => typeof value === "string")
      : [];
    let note: string | undefined;

    if (event.hintFromBlock !== null && event.hintToBlock !== null) {
      const pad = this.config.hintPaddingBlocks;
      const result = await this.indexer.scanRange(
        event.chainId,
        Math.max(0, event.hintFromBlock - pad),
        event.hintToBlock + pad,
        addresses.length > 0 ? addresses : undefined
      );
      if (result.status === "deferred") return { kind: "retry", reason: result.reason || "waiting for confirmations" };
      if (result.status === "skipped") note = result.reason;
    } else {
      note = "no block hint; left to the backup poll";
    }

    // Plain transfers and module or session changes never show up as UserOperations, so the touched accounts are
    // also refreshed from chain. That is what keeps the wallet's numbers right for every kind of event.
    if (this.config.syncOnEvent && addresses.length > 0) {
      const accounts = await this.registry.listAccountsByAddresses(event.chainId, addresses.slice(0, this.config.maxSyncAccountsPerEvent));
      if (accounts.length > 0) {
        const refreshed = await this.refresher.refresh(event.chainId, accounts.map((account) => account.address));
        if (refreshed.failed > 0) return { kind: "retry", reason: `refresh failed for ${refreshed.failed} account(s)` };
      }
    }
    return { kind: "done", note };
  }

  private async purgeOld(): Promise<void> {
    if (Date.now() - this.lastPurgeAt < HOUR_MS) return;
    this.lastPurgeAt = Date.now();
    const before = new Date(Date.now() - this.config.retentionDays * 24 * HOUR_MS);
    const result = await this.repository.purgeBefore(before);
    if (result.count > 0) this.logger.log(`Purged ${result.count} old webhook events`);
  }
}

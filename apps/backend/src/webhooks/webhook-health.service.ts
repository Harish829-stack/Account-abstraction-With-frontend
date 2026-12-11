import { runsBackgroundWork } from "../common/process-role";
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { setWebhookPathReachable, webhookPath } from "../common/webhook-path";
import { IndexerService } from "../indexer/indexer.service";
import { WebhookAccountRefresher } from "./webhook-account-refresher.service";
import { WebhookRegistryRepository } from "./webhook-registry.repository";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
import { loadWebhookConfig, type WebhookConfig } from "./webhook.config";

export const HEARTBEAT_NAME = "webhook-receiver";

export interface FullReconcileReport {
  reason: string;
  at: string;
  accounts: number;
  failed: number;
  truncated: boolean;
}

type FetchFn = typeof fetch;

/**
 * What keeps the webhook path honest.
 *
 *  - Heartbeat: if the backend was down longer than WEBHOOK_DOWN_AFTER_MS, Alchemy's short retries are over and
 *    deliveries were lost. At startup that triggers a full refresh of every account (the indexer's catch-up job handles
 *    the UserOperation side separately).
 *  - Probe: GET <public URL>/health. While it fails (a dead tunnel, DNS, TLS), no delivery can arrive, so the indexer is
 *    told to poll at its fast rate. When it answers again, deliveries lost in between trigger a full refresh.
 */
@Injectable()
export class WebhookHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookHealthService.name);
  private readonly config: WebhookConfig = loadWebhookConfig();
  private beatTimer: NodeJS.Timeout | undefined;
  private probeTimer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private reconciling = false;
  private probing = false;
  private lastProbe: { at: string; ok: boolean; error?: string } | null = null;
  private lastFull: FullReconcileReport | null = null;
  fetchImpl: FetchFn = (input, init) => fetch(input, init);
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly registry: WebhookRegistryRepository,
    private readonly refresher: WebhookAccountRefresher,
    private readonly indexer: IndexerService
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled || !runsBackgroundWork()) return;
    this.first = setTimeout(() => void this.startup(), 3_000);
    this.first.unref?.();
    this.beatTimer = setInterval(() => void this.beat(), this.config.heartbeatIntervalMs);
    this.beatTimer.unref?.();
    if (this.config.manage && this.config.publicUrl) {
      // Until the URL has been seen answering, poll at the fast rate: a webhook path nobody has verified is not a safety net.
      setWebhookPathReachable(false);
      this.probeTimer = setInterval(() => void this.probe(), this.config.probeIntervalMs);
      this.probeTimer.unref?.();
    }
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.probeTimer) clearInterval(this.probeTimer);
  }

  status() {
    return { reachable: webhookPath.reachable, reachableSince: new Date(webhookPath.changedAt).toISOString(), lastProbe: this.lastProbe, lastFullReconcile: this.lastFull };
  }

  private async startup(): Promise<void> {
    try {
      const previous = await this.registry.beat(HEARTBEAT_NAME);
      if (previous && Date.now() - previous.getTime() > this.config.downAfterMs) {
        const seconds = Math.round((Date.now() - previous.getTime()) / 1000);
        this.logger.warn(`Webhook receiver was down for about ${seconds}s; refreshing every account`);
        void this.fullReconcile(`backend was down for ${seconds}s`);
      }
    } catch (error) {
      this.logger.warn(`Heartbeat failed at startup: ${(error as Error).message}`);
    }
    if (this.probeTimer) await this.probe();
  }

  async beat(): Promise<void> {
    const gate = getDependencyGate();
    if (!gate.allow("db")) return;
    try {
      await this.registry.beat(HEARTBEAT_NAME);
      gate.success("db");
    } catch (error) {
      if (isInfraError(error)) gate.failure("db", error);
      this.logger.warn(`Heartbeat failed: ${(error as Error).message}`);
    }
  }

  /** Returns whether the public URL answered. Never throws. */
  async probe(): Promise<boolean> {
    if (!this.config.publicUrl || this.probing) return webhookPath.reachable;
    this.probing = true;
    let ok = false;
    let error: string | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await this.fetchImpl(`${this.config.publicUrl}/health`, { method: "GET", signal: controller.signal });
      ok = response.status >= 200 && response.status <= 299;
      if (!ok) error = `health answered ${response.status}`;
    } catch (caught) {
      error = (caught as Error).name === "AbortError" ? "timeout" : "unreachable";
    } finally {
      clearTimeout(timer);
      this.probing = false;
    }
    this.lastProbe = { at: new Date().toISOString(), ok, ...(error ? { error } : {}) };
    const wasReachable = webhookPath.reachable;
    if (setWebhookPathReachable(ok)) {
      if (ok) {
        this.logger.log("Webhook URL reachable again: back to webhooks, refreshing accounts for anything missed");
        void this.fullReconcile("webhook URL reachable again");
        void this.indexer.catchUp().catch((caught) => this.logger.warn(`Catch-up after reconnect failed: ${(caught as Error).message}`));
      } else if (wasReachable) {
        this.logger.warn(`Webhook URL ${this.config.publicUrl} is unreachable (${error}): polling at the fast rate until it answers`);
      }
    }
    return ok;
  }

  /** Refreshes every account from chain, paced and bounded so a big fleet cannot flood the RPC providers. */
  async fullReconcile(reason: string): Promise<FullReconcileReport> {
    const report: FullReconcileReport = { reason, at: new Date().toISOString(), accounts: 0, failed: 0, truncated: false };
    if (this.reconciling) return this.lastFull ?? report;
    this.reconciling = true;
    try {
      const gap = Math.ceil(1000 / this.config.fullReconcilePerSecond);
      let afterId = 0;
      while (report.accounts < this.config.fullReconcileMaxAccounts) {
        const page = await this.registry.listAccountsAfter(afterId, Math.min(100, this.config.fullReconcileMaxAccounts - report.accounts));
        if (page.length === 0) break;
        for (const account of page) {
          afterId = account.id;
          const result = await this.refresher.refresh(account.chainId, [account.address]);
          report.accounts += 1;
          report.failed += result.failed;
          await this.sleep(gap);
        }
      }
      report.truncated = report.accounts >= this.config.fullReconcileMaxAccounts && (await this.registry.listAccountsAfter(afterId, 1)).length > 0;
      if (report.truncated) this.logger.warn(`Full refresh stopped at WEBHOOK_FULL_RECONCILE_MAX_ACCOUNTS=${this.config.fullReconcileMaxAccounts}; the rest follow with their next event or the backup poll`);
    } catch (error) {
      this.logger.warn(`Full refresh failed: ${(error as Error).message}`);
    } finally {
      this.reconciling = false;
      this.lastFull = report;
    }
    return report;
  }
}

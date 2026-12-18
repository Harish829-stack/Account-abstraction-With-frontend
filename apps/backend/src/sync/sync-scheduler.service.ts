import { runsBackgroundWork } from "../common/process-role";
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { AccountsRepository } from "../accounts/accounts.repository";
import { newAccountsSubscribeFirst, onAccountCreated } from "../common/account-events";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
import { webhookPath } from "../common/webhook-path";
import { RedisService } from "../redis/redis.service";
import { SyncService } from "./sync.service";

const positive = (value: string | undefined, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback);
const MIN = 60_000;

export interface SchedulerConfig {
  enabled: boolean;
  tickMs: number;
  startupDelayMs: number;
  /** Active account, webhooks NOT covering it (or the webhook path is down): poll this often. Harbour: 3 min. */
  gapMs: number;
  /** Active account that webhooks cover: only a safety re-read this often. Harbour: 30 min. */
  safetyMs: number;
  /** Everything else (dormant accounts, and the floor for every account). Harbour: 24 h. */
  fullMs: number;
  /** An account counts as active for this long after creation or its last UserOperation. */
  activeWindowMs: number;
  maxPerTick: number;
  spacingMs: number;
}

export function loadSchedulerConfig(env: NodeJS.ProcessEnv = process.env): SchedulerConfig {
  return {
    enabled: env.SYNC_SCHEDULER_ENABLED !== "false",
    tickMs: positive(env.SYNC_SCHEDULER_TICK_MS, MIN),
    startupDelayMs: positive(env.SYNC_SCHEDULER_STARTUP_DELAY_MS, 20_000),
    gapMs: positive(env.SYNC_GAP_INTERVAL_MS, 3 * MIN),
    safetyMs: positive(env.SYNC_SAFETY_INTERVAL_MS, 30 * MIN),
    fullMs: positive(env.SYNC_FULL_INTERVAL_MS, 24 * 60 * MIN),
    activeWindowMs: positive(env.SYNC_ACTIVE_WINDOW_MS, 7 * 24 * 60 * MIN),
    maxPerTick: positive(env.SYNC_MAX_PER_TICK, 100),
    spacingMs: positive(env.SYNC_SPACING_MS, 150)
  };
}

export interface Candidate {
  address: string;
  chainId: number;
  ledgerUpdatedAt: Date | null;
  _count: { webhookSubscriptions: number };
}

/**
 * Which interval applies to an active account: webhooks cover it only if it is subscribed AND the webhook path is
 * known reachable. Otherwise we are the only source of truth and poll at the gap rate.
 */
export function activeIntervalMs(candidate: Candidate, config: SchedulerConfig, webhooksReachable: boolean): number {
  return candidate._count.webhookSubscriptions > 0 && webhooksReachable ? config.safetyMs : config.gapMs;
}

export function isOverdue(candidate: Candidate, intervalMs: number, now: number): boolean {
  return candidate.ledgerUpdatedAt === null || now - candidate.ledgerUpdatedAt.getTime() >= intervalMs;
}

/**
 * Backend-owned refresh, modelled on Harbour's indexer schedules. Browsers never trigger RPC reads: balances live in
 * the database, webhooks push changes in, and this scheduler re-reads from chain only when a row is overdue.
 *
 *  - active accounts, no webhook cover  -> every gapMs      (3 min)
 *  - active accounts, webhook cover     -> every safetyMs   (30 min, a safety net for missed deliveries)
 *  - dormant accounts                   -> every fullMs     (24 h full pass; doubles as the dormant probe)
 *  - start-up                           -> same tick logic, so only rows that are *overdue* are read; a restart does
 *                                          not re-read the whole fleet
 *
 * Reads go through SyncService, which coalesces, debounces per account and uses one Multicall3 per account. Work is
 * serialised with a small spacing so a burst of overdue rows cannot hammer the RPC, and a Redis lease keeps multiple
 * backend instances from doing the same pass.
 */
@Injectable()
export class SyncSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncSchedulerService.name);
  private readonly config = loadSchedulerConfig();
  private readonly holder = `${process.pid}-${randomUUID()}`;
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private running = false;
  /** Per-account retry-not-before after a failed read, so a dead RPC is not retried every tick. */
  private readonly retryAfter = new Map<string, { at: number; failures: number }>();
  private last: { at: string; active: number; inactive: number; failed: number } | undefined;

  constructor(
    private readonly repo: AccountsRepository,
    private readonly sync: SyncService,
    private readonly redis: RedisService
  ) {}

  private stopListening: (() => void) | undefined;

  onModuleInit(): void {
    // A new account is read right away (coalesced by SyncService) instead of waiting for the next scheduler pass.
    this.stopListening = onAccountCreated(({ address, chainId }) => {
      // With managed webhooks the manager subscribes the address first and then reads it (one read, no gap).
      if (newAccountsSubscribeFirst()) return;
      void this.sync.syncAccount(address, chainId, "FULL_SYNC").catch((error: Error) => this.logger.warn(`Initial sync of ${address} failed: ${error.message.slice(0, 160)}`));
    });
    if (!this.config.enabled || !runsBackgroundWork()) return;
    this.first = setTimeout(() => void this.tick(), this.config.startupDelayMs);
    this.first.unref?.();
    this.timer = setInterval(() => void this.tick(), this.config.tickMs);
    this.timer.unref?.();
    this.logger.log(`Sync scheduler: active ${this.config.gapMs / MIN}m (no webhook) / ${this.config.safetyMs / MIN}m (webhook), full ${this.config.fullMs / MIN}m`);
  }

  onModuleDestroy(): void {
    this.stopListening?.();
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  lastRun() {
    return this.last;
  }

  async tick(now = Date.now()): Promise<{ active: number; inactive: number; failed: number }> {
    const result = { active: 0, inactive: 0, failed: 0 };
    if (this.running) return result;
    const gate = getDependencyGate();
    if (!gate.allow("db")) return result;
    this.running = true;
    const lease = `sync:scheduler`;
    let leased = false;
    try {
      const status = await this.redis.tryLease(lease, this.holder, Math.max(this.config.tickMs * 2, 30_000));
      if (status === "held") return result; // another instance owns this pass
      leased = status === "acquired";

      const activeSince = new Date(now - this.config.activeWindowMs);
      const reachable = webhookPath.reachable;
      const activeRows = await this.repo.listSyncCandidates({ tier: "active", activeSince, staleBefore: new Date(now - this.config.gapMs), limit: this.config.maxPerTick });
      const dueActive = activeRows.filter((row) => isOverdue(row, activeIntervalMs(row, this.config, reachable), now));
      const budget = Math.max(0, this.config.maxPerTick - dueActive.length);
      const dormant = budget > 0
        ? await this.repo.listSyncCandidates({ tier: "inactive", activeSince, staleBefore: new Date(now - this.config.fullMs), limit: budget })
        : [];
      gate.success("db");

      for (const [tier, rows] of [["active", dueActive], ["inactive", dormant]] as const) {
        for (const row of rows) {
          const key = `${row.chainId}:${row.address.toLowerCase()}`;
          if ((this.retryAfter.get(key)?.at ?? 0) > now) continue;
          try {
            await this.sync.syncAccount(row.address, row.chainId, "FULL_SYNC");
            this.retryAfter.delete(key);
            result[tier] += 1;
          } catch (error) {
            result.failed += 1;
            const failures = (this.retryAfter.get(key)?.failures ?? 0) + 1;
            this.retryAfter.set(key, { at: now + Math.min(30 * MIN, 30_000 * 2 ** (failures - 1)), failures });
            this.logger.warn(`Scheduled sync of ${row.address} on chain ${row.chainId} failed: ${(error as Error).message.slice(0, 160)}`);
            if (isInfraError(error)) gate.failure("db", error);
            if (!gate.isUp("db")) return result;
          }
          await new Promise((resolve) => setTimeout(resolve, this.config.spacingMs));
        }
      }
    } catch (error) {
      if (isInfraError(error)) gate.failure("db", error);
      this.logger.warn(`Sync scheduler tick failed: ${(error as Error).message.slice(0, 200)}`);
    } finally {
      if (leased) await this.redis.releaseLease(lease, this.holder);
      this.last = { at: new Date().toISOString(), ...result };
      this.running = false;
    }
    return result;
  }
}

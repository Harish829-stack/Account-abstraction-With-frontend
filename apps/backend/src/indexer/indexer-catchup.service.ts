import { runsBackgroundWork } from "../common/process-role";
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { IndexerService } from "./indexer.service";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
import type { CatchUpReport } from "./indexer.types";

/**
 * Runs the indexer catch-up job shortly after startup (to close any gap left by downtime) and then on a slow timer
 * (to re-verify recent blocks). Webhooks and the regular poll make it rarely find anything; that is the point.
 */
@Injectable()
export class IndexerCatchUpService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IndexerCatchUpService.name);
  private readonly enabled = process.env.USEROP_INDEXER_ENABLED !== "false" && process.env.USEROP_INDEXER_CATCHUP_ENABLED !== "false" && runsBackgroundWork();
  private readonly intervalMs = readPositive("USEROP_INDEXER_CATCHUP_INTERVAL_MS", 10 * 60_000);
  private readonly startupDelayMs = readPositive("USEROP_INDEXER_CATCHUP_STARTUP_DELAY_MS", 5_000);
  private readonly budgetMs = readPositive("USEROP_INDEXER_CATCHUP_BUDGET_MS", 120_000);
  private timer: NodeJS.Timeout | undefined;
  private startup: NodeJS.Timeout | undefined;
  private running = false;
  private last: { at: string; reports: CatchUpReport[] } | null = null;

  constructor(private readonly indexer: IndexerService) {}

  onModuleInit(): void {
    if (!this.enabled) return;
    this.startup = setTimeout(() => void this.run(), this.startupDelayMs);
    this.startup.unref?.();
    this.timer = setInterval(() => void this.run(), this.intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.startup) clearTimeout(this.startup);
    if (this.timer) clearInterval(this.timer);
  }

  async run(): Promise<CatchUpReport[]> {
    if (this.running) return this.last?.reports ?? [];
    if (!getDependencyGate().allow("db")) return this.last?.reports ?? [];
    this.running = true;
    try {
      const reports = await this.indexer.catchUp(this.budgetMs);
      getDependencyGate().success("db");
      this.last = { at: new Date().toISOString(), reports };
      for (const report of reports) {
        if (report.indexedOps > 0) this.logger.log(`Catch-up on chain ${report.chainId} recovered ${report.indexedOps} operation(s)`);
        if (report.status === "behind") this.logger.warn(`Chain ${report.chainId} still behind after catch-up: at ${report.indexedTo}, target ${report.target}`);
      }
      return reports;
    } catch (error) {
      if (isInfraError(error)) getDependencyGate().failure("db", error);
      this.logger.warn(`Catch-up run failed: ${(error as Error).message}`);
      return [];
    } finally {
      this.running = false;
    }
  }

  lastRun() {
    return this.last;
  }
}

function readPositive(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

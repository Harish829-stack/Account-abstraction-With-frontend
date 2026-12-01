import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { ConfigService } from "../config/config.service";
import type { HealthCheckItem, HealthResponse, HealthStatus } from "./health.types";

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService
  ) {}

  liveness(): HealthResponse {
    return {
      status: "ok",
      service: "aa-smart-wallet-backend",
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime())
    };
  }

  async readiness(): Promise<HealthResponse> {
    const [database, redis, config] = await Promise.all([
      this.measure(() => this.checkDatabase()),
      this.measure(() => this.checkRedis()),
      this.measure(() => this.checkConfig())
    ]);
    const checks = { database, redis, config };

    return {
      ...this.liveness(),
      status: this.rollupStatus(checks),
      checks
    };
  }

  private async checkDatabase(): Promise<HealthCheckItem> {
    await withTimeout(this.prisma.$queryRaw`SELECT 1`, 3_000);
    return { status: "ok" };
  }

  private async checkRedis(): Promise<HealthCheckItem> {
    const status = await withTimeout(this.redis.ping(), 3_000);
    if (status === "disabled") return { status, message: "REDIS_URL is not configured" };
    return { status };
  }

  private async checkConfig(): Promise<HealthCheckItem> {
    const config = await withTimeout(this.configService.getConfig(), 3_000);
    if (config.chains.length === 0) {
      return { status: "error", message: "No active chains available" };
    }
    return { status: "ok", message: `${config.chains.length} active chain(s)` };
  }

  private async measure(check: () => Promise<HealthCheckItem>): Promise<HealthCheckItem> {
    const started = Date.now();
    try {
      const result = await check();
      return { ...result, latencyMs: Date.now() - started };
    } catch {
      // Readiness is public (load balancers and orchestrators probe it without a session): never echo driver
      // errors, which can contain hostnames or connection strings.
      return { status: "error", message: "check failed", latencyMs: Date.now() - started };
    }
  }

  private rollupStatus(checks: Record<string, HealthCheckItem>): HealthStatus {
    const statuses = Object.values(checks).map((check) => check.status);
    if (statuses.includes("error")) return "error";
    if (statuses.includes("degraded")) return "degraded";
    return "ok";
  }
}

/** A hung dependency must make readiness fail fast, not hang the probe. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })
  ]).finally(() => clearTimeout(timer));
}

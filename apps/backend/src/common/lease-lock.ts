import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { RedisService } from "../redis/redis.service";

export type LeaseResult<T> = { ran: true; value: T } | { ran: false; reason: "held" };

/**
 * Runs a job under a named lease so only one backend instance (and one loop within an instance) does it at a time.
 * Within the process a local set always applies. Across instances Redis is used when configured; if Redis is down
 * the job still runs (fail open): every job guarded here is idempotent, so the cost of a duplicate is only work.
 */
@Injectable()
export class LeaseLock {
  private readonly local = new Set<string>();

  constructor(private readonly redis: RedisService) {}

  async run<T>(name: string, ttlMs: number, job: () => Promise<T>): Promise<LeaseResult<T>> {
    if (this.local.has(name)) return { ran: false, reason: "held" };
    this.local.add(name);
    const key = `lease:${name}`;
    const token = randomUUID();
    try {
      const lease = await this.redis.tryLease(key, token, ttlMs);
      if (lease === "held") return { ran: false, reason: "held" };
      try {
        return { ran: true, value: await job() };
      } finally {
        if (lease === "acquired") await this.redis.releaseLease(key, token);
      }
    } finally {
      this.local.delete(name);
    }
  }
}

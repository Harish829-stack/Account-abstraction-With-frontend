import { HttpException, HttpStatus, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import Redis from "ioredis";
import { LogThrottle, throttled } from "../common/log-throttle";
import { getDependencyGate } from "../common/dependency-gate";

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis | null;
  /** A Redis outage fails every command; log it once per window with a count instead of once per command. */
  private readonly outages = new LogThrottle(Number(process.env.REDIS_LOG_THROTTLE_MS) > 0 ? Number(process.env.REDIS_LOG_THROTTLE_MS) : 30_000);

  constructor() {
    const redisUrl = process.env.REDIS_URL;
    this.client = this.createClient(redisUrl);
    this.client?.on("error", (error) => {
      getDependencyGate().failure("redis", error);
      throttled(this.outages, "connection", `Redis connection error: ${error.message}`, (line) => this.logger.warn(line));
    });
    this.client?.on("ready", () => {
      this.outages.reset("connection");
      getDependencyGate().success("redis");
    });
  }

  async get(key: string): Promise<string | null> {
    if (!this.client) return null;
    try {
      await this.connect();
      // Await inside the try block so asynchronous ioredis failures are caught.
      // Returning the promise directly lets a rejected command bypass this catch
      // and turns an optional cache outage into an HTTP 500.
      return await this.client.get(key);
    } catch (error) {
      throttled(this.outages, "get", `Redis get failed for ${key}: ${(error as Error).message}`, (line) => this.logger.warn(line));
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!this.client) return;
    try {
      await this.connect();
      await this.client.set(key, JSON.stringify(value), "EX", ttlSeconds);
    } catch (error) {
      throttled(this.outages, "set", `Redis set failed for ${key}: ${(error as Error).message}`, (line) => this.logger.warn(line));
    }
  }

  async del(key: string): Promise<void> {
    if (!this.client) return;
    try {
      await this.connect();
      await this.client.del(key);
    } catch (error) {
      throttled(this.outages, "del", `Redis del failed for ${key}: ${(error as Error).message}`, (line) => this.logger.warn(line));
    }
  }

  async publish(channel: string, payload: unknown): Promise<void> {
    if (!this.client) return;
    try {
      await this.connect();
      await this.client.publish(channel, JSON.stringify(payload));
    } catch (error) {
      throttled(this.outages, "publish", `Redis publish failed for ${channel}: ${(error as Error).message}`, (line) => this.logger.warn(line));
    }
  }

  async ping(): Promise<"ok" | "disabled" | "error"> {
    if (!this.client) return "disabled";
    try {
      await this.connect();
      const pong = await this.client.ping();
      return pong === "PONG" ? "ok" : "error";
    } catch (error) {
      throttled(this.outages, "ping", `Redis ping failed: ${(error as Error).message}`, (line) => this.logger.warn(line));
      return "error";
    }
  }

  // Authentication storage must fail closed; the optional cache methods above intentionally do not.
  private async authCommand<T>(operation: (client: Redis) => Promise<T>): Promise<T> {
    if (!this.client) throw new ServiceUnavailableException("Authentication storage is unavailable");
    try {
      await this.connect();
      return await operation(this.client);
    } catch {
      throw new ServiceUnavailableException("Authentication storage is unavailable");
    }
  }

  authGet(key: string): Promise<string | null> {
    return this.authCommand((client) => client.get(key));
  }

  async authSet(key: string, value: string, ttl: number): Promise<void> {
    await this.authCommand((client) => client.set(key, value, "EX", ttl));
  }

  async authDelete(key: string): Promise<void> {
    await this.authCommand((client) => client.del(key));
  }

  async authConsume(key: string): Promise<string | null> {
    return this.authCommand(async (client) => await client.eval(
      "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]) end; return v",
      1, key
    ) as string | null);
  }

  async authRateLimit(key: string, limit: number, windowSeconds: number): Promise<void> {
    const count = await this.authCommand(async (client) => Number(await client.eval(
      "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; return n",
      1, key, windowSeconds
    )));
    if (count > limit) throw new HttpException("Too many sign-in requests", HttpStatus.TOO_MANY_REQUESTS);
  }

  /**
   * Fixed-window counter shared by every replica (general request rate limit). Returns the count in the current window
   * and the window's remaining time, or null when Redis is not configured or unreachable so the caller can fall back
   * (the HTTP limiter fails open to a per-process window; security limits use authRateLimit, which fails closed).
   */
  async rateLimit(key: string, windowMs: number): Promise<{ count: number; resetMs: number } | null> {
    if (!this.client) return null;
    try {
      await this.connect();
      const [count, ttl] = await this.client.eval(
        "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end; "
        + "return { n, redis.call('PTTL', KEYS[1]) }",
        1, key, windowMs
      ) as [number, number];
      return { count: Number(count), resetMs: Number(ttl) > 0 ? Number(ttl) : windowMs };
    } catch (error) {
      getDependencyGate().failure("redis", error);
      throttled(this.outages, "rate-limit", `Redis rate limit unavailable: ${(error as Error).message}`, (line) => this.logger.warn(line));
      return null;
    }
  }

  /**
   * Distributed lease: SET key token NX PX ttl. Returns "acquired", "held" (someone else has it) or "unavailable"
   * (Redis not configured or unreachable) so callers decide whether to fail open or closed.
   */
  async tryLease(key: string, token: string, ttlMs: number): Promise<"acquired" | "held" | "unavailable"> {
    if (!this.client) return "unavailable";
    try {
      await this.connect();
      const result = await this.client.set(key, token, "PX", ttlMs, "NX");
      return result === "OK" ? "acquired" : "held";
    } catch (error) {
      this.logger.warn(`Redis lease failed for ${key}: ${(error as Error).message}`);
      return "unavailable";
    }
  }

  /** Releases a lease only if we still own it (compare-and-delete), so an expired lease taken over is not stolen back. */
  async releaseLease(key: string, token: string): Promise<void> {
    if (!this.client) return;
    try {
      await this.connect();
      await this.client.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end", 1, key, token);
    } catch (error) {
      this.logger.warn(`Redis lease release failed for ${key}: ${(error as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      this.client.disconnect();
    }
  }

  private async connect(): Promise<void> {
    if (this.client && this.client.status === "wait") {
      await this.client.connect();
    }
  }

  private createClient(redisUrl: string | undefined): Redis | null {
    if (!redisUrl) return null;

    try {
      const parsed = new URL(redisUrl);
      if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
        this.logger.warn(`Ignoring REDIS_URL with unsupported protocol: ${parsed.protocol}`);
        return null;
      }
    } catch (error) {
      this.logger.warn(`Ignoring invalid REDIS_URL: ${(error as Error).message}`);
      return null;
    }

    return new Redis(redisUrl, {
      lazyConnect: true,
      connectTimeout: 3000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false
    });
  }
}

import { EventEmitter } from "node:events";
import { Logger } from "@nestjs/common";
import Redis from "ioredis";

export type AaEventType =
  | "userop.submitted"
  | "userop.confirmed"
  | "userop.reverted"
  | "userop.dropped"
  /** The cached ledger (ETH/USDC balance, allowance, Aave, deployed, session module) changed. Clients re-read the DB. */
  | "balance.changed"
  /** Modules, sessions, agents or other account state changed. Clients re-read the DB. */
  | "account.updated"
  /** Chain-wide market data (prices, Aave rate/liquidity) changed. Sent to every signed-in wallet on that chain. */
  | "market.changed";

/**
 * What travels on the bus. Kept small and free of secrets: other services (dashboard, chatbot, financial agent)
 * read it, and SSE clients see it. Addresses are lowercase.
 */
export interface AaEvent {
  /** Stream id, set by the bus. */
  id?: string;
  type: AaEventType;
  chainId: number;
  account: string;
  owner?: string;
  userOpHash?: string;
  txHash?: string;
  blockNumber?: number;
  reason?: string;
  /** For balance.changed: the ledger fields that changed (e.g. ["ethBalanceWei"]). Values are read from the API, not carried here. */
  changed?: string[];
  /** For account.updated: what changed ("agents", "decisions"). Clients re-read the matching API. */
  scopes?: string[];
  source: string;
  at: string;
}

export type EventListener = (event: AaEvent) => void;
export type EventHandler = (event: AaEvent) => Promise<void>;

export interface ConsumeOptions {
  /** Messages a crashed consumer left unacknowledged are taken over after this idle time. */
  claimIdleMs?: number;
  /** Attempts before a message is moved to the dead-letter stream. */
  maxDeliveries?: number;
  blockMs?: number;
}

/**
 * Small publish/subscribe contract. Publishing never throws (status updates must not fail because the bus is down).
 * `subscribe` is best-effort live fan-out (SSE); `consume` is at-least-once delivery through a named group.
 * The Redis Streams implementation can be swapped for NATS JetStream behind the same interface.
 */
export abstract class EventBus {
  abstract publish(event: Omit<AaEvent, "at" | "id"> & { at?: string }): Promise<void>;
  abstract subscribe(listener: EventListener): () => void;
  abstract consume(group: string, consumer: string, handler: EventHandler, options?: ConsumeOptions): () => Promise<void>;
  abstract status(): Promise<Record<string, unknown>>;
  abstract close(): Promise<void>;
}

function stamp(event: Omit<AaEvent, "at" | "id"> & { at?: string }): AaEvent {
  return {
    ...event,
    account: event.account.toLowerCase(),
    owner: event.owner?.toLowerCase(),
    userOpHash: event.userOpHash?.toLowerCase(),
    at: event.at ?? new Date().toISOString()
  };
}

/** Single-process bus: used when Redis is not configured, and in tests. */
export class InMemoryEventBus extends EventBus {
  private readonly emitter = new EventEmitter();
  private seq = 0;
  private published = 0;

  constructor() {
    super();
    this.emitter.setMaxListeners(0);
  }

  async publish(input: Omit<AaEvent, "at" | "id"> & { at?: string }): Promise<void> {
    const event = { ...stamp(input), id: `${Date.now()}-${this.seq++}` };
    this.published += 1;
    this.emitter.emit("event", event);
  }

  subscribe(listener: EventListener): () => void {
    const wrapped = (event: AaEvent) => {
      try {
        listener(event);
      } catch {
        // A broken listener must not break publishing.
      }
    };
    this.emitter.on("event", wrapped);
    return () => this.emitter.off("event", wrapped);
  }

  consume(_group: string, _consumer: string, handler: EventHandler, options: ConsumeOptions = {}): () => Promise<void> {
    const max = options.maxDeliveries ?? 5;
    const listener = (event: AaEvent) => {
      void (async () => {
        for (let attempt = 1; attempt <= max; attempt += 1) {
          try {
            await handler(event);
            return;
          } catch {
            // retry immediately; in-memory delivery has nothing durable to wait on
          }
        }
      })();
    };
    this.emitter.on("event", listener);
    return async () => {
      this.emitter.off("event", listener);
    };
  }

  async status() {
    return { backend: "memory", published: this.published, subscribers: this.emitter.listenerCount("event") };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export interface RedisBusOptions {
  url: string;
  stream?: string;
  maxLen?: number;
  /** Factory for tests. */
  createClient?: (url: string) => Redis;
}

/**
 * Redis Streams bus. One stream (`aa:events` by default) capped with MAXLEN ~ so it cannot grow without bound.
 * - publish: XADD; if Redis is unreachable the event is still delivered to this instance's live subscribers.
 * - subscribe: a background XREAD tail fans every instance's events out to local listeners (SSE on any node sees all).
 * - consume: consumer groups with XACK, XAUTOCLAIM of stale pending entries, and a dead-letter stream.
 */
export class RedisStreamsEventBus extends EventBus {
  private readonly logger = new Logger("EventBus");
  private readonly stream: string;
  private readonly maxLen: number;
  private readonly publisher: Redis;
  private readonly local = new InMemoryEventBus();
  private tail: Redis | null = null;
  private tailRunning = false;
  private readonly consumers = new Set<{ stop: () => void; client: Redis }>();
  private closed = false;
  private publishFailures = 0;
  private readonly create: (url: string) => Redis;

  constructor(private readonly options: RedisBusOptions) {
    super();
    this.stream = options.stream ?? "aa:events";
    this.maxLen = options.maxLen ?? 10_000;
    this.create = options.createClient ?? ((url) => new Redis(url, { lazyConnect: true, connectTimeout: 3_000, maxRetriesPerRequest: 1, enableOfflineQueue: false }));
    this.publisher = this.create(options.url);
    this.publisher.on("error", () => undefined);
  }

  get streamKey(): string {
    return this.stream;
  }

  async publish(input: Omit<AaEvent, "at" | "id"> & { at?: string }): Promise<void> {
    const event = stamp(input);
    try {
      if (this.publisher.status === "wait") await this.publisher.connect();
      await this.publisher.xadd(this.stream, "MAXLEN", "~", String(this.maxLen), "*", "e", JSON.stringify(event));
      if (!this.tailRunning) await this.local.publish(event);
    } catch (error) {
      this.publishFailures += 1;
      this.logger.warn(`Event publish to Redis failed, delivered locally only: ${(error as Error).message}`);
      await this.local.publish(event);
    }
  }

  subscribe(listener: EventListener): () => void {
    this.startTail();
    return this.local.subscribe(listener);
  }

  private startTail(): void {
    if (this.tailRunning || this.closed) return;
    this.tailRunning = true;
    this.tail = this.create(this.options.url);
    this.tail.on("error", () => undefined);
    const client = this.tail;
    void (async () => {
      let lastId = "$";
      while (!this.closed) {
        try {
          if (client.status === "wait") await client.connect();
          const result = await client.xread("COUNT", 200, "BLOCK", 5_000, "STREAMS", this.stream, lastId) as [string, [string, string[]][]][] | null;
          for (const [, entries] of result ?? []) {
            for (const [id, fields] of entries) {
              lastId = id;
              const event = parseEntry(id, fields);
              if (event) await this.local.publish(event);
            }
          }
        } catch (error) {
          if (this.closed) break;
          this.logger.warn(`Event tail read failed: ${(error as Error).message}`);
          await sleep(1_000);
        }
      }
    })();
  }

  consume(group: string, consumer: string, handler: EventHandler, options: ConsumeOptions = {}): () => Promise<void> {
    const client = this.create(this.options.url);
    client.on("error", () => undefined);
    const claimIdleMs = options.claimIdleMs ?? 60_000;
    const maxDeliveries = options.maxDeliveries ?? 5;
    const blockMs = options.blockMs ?? 5_000;
    const attempts = new Map<string, number>();
    let stopped = false;
    let done: Promise<void> = Promise.resolve();
    const entry = { stop: () => { stopped = true; }, client };
    this.consumers.add(entry);

    let failedThisRound = false;
    const handle = async (id: string, fields: string[]) => {
      const event = parseEntry(id, fields);
      if (!event) {
        await client.xack(this.stream, group, id);
        return;
      }
      try {
        await handler(event);
        await client.xack(this.stream, group, id);
        attempts.delete(id);
      } catch (error) {
        const count = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, count);
        failedThisRound = true;
        if (count >= maxDeliveries) {
          // Park it where an operator can look, and stop it blocking the group.
          await client.xadd(`${this.stream}:dead`, "MAXLEN", "~", "1000", "*", "e", fields[fields.indexOf("e") + 1] ?? "", "group", group, "error", String((error as Error)?.message ?? "").slice(0, 200));
          await client.xack(this.stream, group, id);
          attempts.delete(id);
        }
      }
    };

    done = (async () => {
      try {
        if (client.status === "wait") await client.connect();
        await client.xgroup("CREATE", this.stream, group, "$", "MKSTREAM").catch((error: Error) => {
          if (!/BUSYGROUP/.test(error.message)) throw error;
        });
      } catch (error) {
        this.logger.warn(`Event consumer ${group} could not start: ${(error as Error).message}`);
      }
      while (!stopped && !this.closed) {
        try {
          // Take over entries another consumer (or a previous run of this one) left unacknowledged.
          const claimed = await client.xautoclaim(this.stream, group, consumer, claimIdleMs, "0-0", "COUNT", 50) as [string, [string, string[]][]];
          for (const [id, fields] of claimed[1] ?? []) {
            if (fields) await handle(id, fields);
          }
          // Our own unacknowledged entries (handler failed earlier) are retried before new ones.
          const own = await client.xreadgroup("GROUP", group, consumer, "COUNT", 50, "STREAMS", this.stream, "0") as [string, [string, string[]][]][] | null;
          for (const [, entries] of own ?? []) for (const [id, fields] of entries) if (fields) await handle(id, fields);
          const fresh = await client.xreadgroup("GROUP", group, consumer, "COUNT", 50, "BLOCK", blockMs, "STREAMS", this.stream, ">") as [string, [string, string[]][]][] | null;
          for (const [, entries] of fresh ?? []) for (const [id, fields] of entries) await handle(id, fields);
          if (failedThisRound) {
            failedThisRound = false;
            await sleep(500);
          }
        } catch (error) {
          if (stopped || this.closed) break;
          this.logger.warn(`Event consumer ${group} read failed: ${(error as Error).message}`);
          await sleep(1_000);
        }
      }
    })();

    return async () => {
      stopped = true;
      client.disconnect();
      this.consumers.delete(entry);
      await done.catch(() => undefined);
    };
  }

  async status() {
    try {
      if (this.publisher.status === "wait") await this.publisher.connect();
      const length = await this.publisher.xlen(this.stream);
      const groups = await this.publisher.xinfo("GROUPS", this.stream).catch(() => []) as unknown[];
      return {
        backend: "redis-streams",
        stream: this.stream,
        length,
        groups: (groups as unknown[][]).map((g) => toObject(g)),
        publishFailures: this.publishFailures
      };
    } catch (error) {
      return { backend: "redis-streams", stream: this.stream, error: (error as Error).message, publishFailures: this.publishFailures };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.consumers) {
      entry.stop();
      entry.client.disconnect();
    }
    this.tail?.disconnect();
    this.publisher.disconnect();
    await this.local.close();
  }
}

function parseEntry(id: string, fields: string[]): AaEvent | null {
  const index = fields.indexOf("e");
  if (index < 0) return null;
  try {
    const parsed = JSON.parse(fields[index + 1]) as AaEvent;
    if (!parsed || typeof parsed.type !== "string" || typeof parsed.chainId !== "number") return null;
    return { ...parsed, id };
  } catch {
    return null;
  }
}

function toObject(pairs: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i + 1 < pairs.length; i += 2) out[String(pairs[i])] = pairs[i + 1];
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/** Picks the implementation from env: Redis Streams when REDIS_URL is set (and EVENT_BUS is not "memory"). */
export function createEventBus(env: Record<string, string | undefined> = process.env): EventBus {
  const url = env.REDIS_URL;
  if (env.EVENT_BUS === "memory" || !url || !/^rediss?:\/\//.test(url)) return new InMemoryEventBus();
  const maxLen = Number(env.EVENT_BUS_MAXLEN);
  return new RedisStreamsEventBus({ url, stream: env.EVENT_BUS_STREAM || "aa:events", maxLen: Number.isFinite(maxLen) && maxLen > 0 ? maxLen : 10_000 });
}

import Redis from "ioredis";
import { InMemoryEventBus, RedisStreamsEventBus, createEventBus, type AaEvent } from "../src/events/event-bus";
import { EventsController } from "../src/events/events.controller";
import type { AuthSession } from "../src/auth/auth.service";

const base = { chainId: 11155111, account: "0x00000000000000000000000000000000000000AA", owner: "0x00000000000000000000000000000000000000BB", source: "test" } as const;
const waitFor = async (check: () => boolean, ms = 4_000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("InMemoryEventBus", () => {
  it("fans out, lowercases addresses, stamps time and survives a throwing listener", async () => {
    const bus = new InMemoryEventBus();
    const got: AaEvent[] = [];
    bus.subscribe(() => { throw new Error("bad listener"); });
    const off = bus.subscribe((e) => got.push(e));
    await bus.publish({ ...base, type: "userop.confirmed", userOpHash: "0xABCD" });
    off();
    await bus.publish({ ...base, type: "userop.dropped" });
    expect(got).toEqual([expect.objectContaining({ type: "userop.confirmed", account: base.account.toLowerCase(), owner: base.owner.toLowerCase(), userOpHash: "0xabcd", at: expect.any(String), id: expect.any(String) })]);
  });

  it("createEventBus picks memory without REDIS_URL and Redis Streams with it", async () => {
    expect(createEventBus({})).toBeInstanceOf(InMemoryEventBus);
    expect(createEventBus({ REDIS_URL: "redis://localhost:1", EVENT_BUS: "memory" })).toBeInstanceOf(InMemoryEventBus);
    const redis = createEventBus({ REDIS_URL: "redis://localhost:1" });
    expect(redis).toBeInstanceOf(RedisStreamsEventBus);
    await redis.close();
  });
});

describe("SSE stream", () => {
  it("only forwards events owned by the signed-in wallet on its chain", async () => {
    const bus = new InMemoryEventBus();
    const controller = new EventsController(bus);
    const session = { sub: base.owner.toLowerCase(), chainId: base.chainId } as AuthSession;
    const received: unknown[] = [];
    const sub = controller.stream({ auth: session }).subscribe((m) => received.push(m));
    await bus.publish({ ...base, type: "userop.confirmed" });
    await bus.publish({ ...base, owner: "0x00000000000000000000000000000000000000cc", type: "userop.confirmed" });
    await bus.publish({ ...base, chainId: 1, type: "userop.confirmed" });
    sub.unsubscribe();
    await bus.publish({ ...base, type: "userop.dropped" });
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(expect.objectContaining({ type: "userop.confirmed" }));
  });
});

describe("RedisStreamsEventBus when Redis is unreachable", () => {
  it("publish never throws and still reaches local subscribers", async () => {
    const bus = new RedisStreamsEventBus({ url: "redis://127.0.0.1:1", stream: "t:unreachable" });
    const got: AaEvent[] = [];
    // subscribe without starting a tail against a dead server for long
    const off = bus.subscribe((e) => got.push(e));
    await expect(bus.publish({ ...base, type: "userop.confirmed" })).resolves.toBeUndefined();
    await waitFor(() => got.length === 1);
    off();
    await bus.close();
  });
});

const REDIS = process.env.INTEGRATION_REDIS_URL;
const describeRedis = REDIS ? describe : describe.skip;

describeRedis("RedisStreamsEventBus (integration, needs INTEGRATION_REDIS_URL)", () => {
  let admin: Redis;
  const stream = `test:events:${Date.now()}`;
  beforeAll(() => { admin = new Redis(REDIS!); });
  afterAll(async () => { await admin.del(stream, `${stream}:dead`); admin.disconnect(); });

  it("events published on one instance reach subscribers on another (cluster-wide SSE)", async () => {
    const a = new RedisStreamsEventBus({ url: REDIS!, stream });
    const b = new RedisStreamsEventBus({ url: REDIS!, stream });
    const got: AaEvent[] = [];
    b.subscribe((e) => got.push(e));
    await new Promise((r) => setTimeout(r, 200)); // let the tail start at "$"
    await a.publish({ ...base, type: "userop.submitted", userOpHash: "0x01" });
    await waitFor(() => got.length === 1);
    expect(got[0]).toEqual(expect.objectContaining({ type: "userop.submitted", userOpHash: "0x01", id: expect.stringMatching(/^\d+-\d+$/) }));
    await a.close();
    await b.close();
  });

  it("consumer groups: each event once per group, retried on failure, dead-lettered after max deliveries", async () => {
    const bus = new RedisStreamsEventBus({ url: REDIS!, stream });
    const seenA: string[] = [];
    const seenB: string[] = [];
    let failures = 0;
    const stopA = bus.consume("groupA", "c1", async (e) => { seenA.push(e.userOpHash!); }, { blockMs: 100 });
    const stopB = bus.consume("groupB", "c1", async (e) => {
      if (e.userOpHash === "0xpoison") { failures += 1; throw new Error("cannot handle"); }
      seenB.push(e.userOpHash!);
    }, { blockMs: 100, maxDeliveries: 3 });
    await new Promise((r) => setTimeout(r, 300));
    await bus.publish({ ...base, type: "userop.confirmed", userOpHash: "0x10" });
    await bus.publish({ ...base, type: "userop.confirmed", userOpHash: "0xpoison" });
    await bus.publish({ ...base, type: "userop.confirmed", userOpHash: "0x11" });
    await waitFor(() => seenA.length === 3 && seenB.length === 2 && failures >= 3, 8_000);
    expect(seenA).toEqual(["0x10", "0xpoison", "0x11"]);
    expect(seenB).toEqual(expect.arrayContaining(["0x10", "0x11"]));
    await new Promise((r) => setTimeout(r, 200));
    const dead = await admin.xrange(`${stream}:dead`, "-", "+");
    expect(dead.length).toBe(1);
    const pendingB = await admin.xpending(stream, "groupB") as [number, ...unknown[]];
    expect(pendingB[0]).toBe(0);
    await stopA();
    await stopB();
    await bus.close();
  });

  it("a crashed consumer's unacknowledged events are taken over by another (XAUTOCLAIM)", async () => {
    const group = "groupCrash";
    const bus = new RedisStreamsEventBus({ url: REDIS!, stream });
    await admin.xgroup("CREATE", stream, group, "$", "MKSTREAM").catch(() => undefined);
    await bus.publish({ ...base, type: "userop.confirmed", userOpHash: "0x20" });
    // "crashed" consumer reads but never acks
    await admin.xreadgroup("GROUP", group, "dead-worker", "COUNT", 10, "STREAMS", stream, ">");
    const seen: string[] = [];
    const stop = bus.consume(group, "live-worker", async (e) => { seen.push(e.userOpHash!); }, { blockMs: 100, claimIdleMs: 50 });
    await waitFor(() => seen.includes("0x20"), 5_000);
    await stop();
    await bus.close();
  });

  it("the stream is capped (MAXLEN ~)", async () => {
    const capped = `${stream}:capped`;
    const bus = new RedisStreamsEventBus({ url: REDIS!, stream: capped, maxLen: 10 });
    for (let i = 0; i < 300; i += 1) await bus.publish({ ...base, type: "userop.confirmed" });
    expect(await admin.xlen(capped)).toBeLessThan(300);
    await admin.del(capped);
    await bus.close();
  });
});

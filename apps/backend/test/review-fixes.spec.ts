import { createHmac } from "node:crypto";
import { UnauthorizedException } from "@nestjs/common";
import { keccak256 } from "ethers";
import { RpcError, RpcGateway, loadRpcGatewayConfig, type FetchLike } from "../src/common/rpc";
import { classifyRpcFailure } from "../src/common/rpc/classify";
import { TokenBucket } from "../src/common/rpc/bucket";
import { WebhookRepository } from "../src/webhooks/webhook.repository";
import { WebhookService } from "../src/webhooks/webhook.service";
import { WebhookKeyStore } from "../src/webhooks/webhook-keystore.service";
import { matchAlchemySigningKey } from "../src/webhooks/webhook.signature";

/**
 * Regression tests for problems found while reviewing items 1-3 (gateway, indexer, webhooks).
 */

const A = "https://a.example/rpc";
const B = "https://b.example/rpc";

type Reply = { status?: number; body: unknown } | "hang" | "boom";
function harness(routes: Record<string, (method: string, params: any[]) => Reply>, env: Record<string, string> = {}) {
  let t = 5_000_000;
  const calls: Array<{ url: string; method: string; params: any[] }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url, method, params });
    const reply = routes[url](method, params);
    if (reply === "boom") throw new TypeError("fetch failed");
    if (reply === "hang") {
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    }
    const status = reply.status ?? 200;
    return { ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(reply.body) };
  };
  const gateway = new RpcGateway(loadRpcGatewayConfig({ RPC_ATTEMPT_TIMEOUT_MS: "30", RPC_PROVIDER_RPS: "custom=1000", ...env }), {
    fetch: fetchImpl, now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0.5
  });
  return { gateway, calls, advance: (ms: number) => { t += ms; } };
}
const fail = (p: Promise<unknown>): Promise<RpcError> => p.then(() => { throw new Error("expected a failure"); }, (e) => e as RpcError);
const result = (value: unknown): Reply => ({ body: { jsonrpc: "2.0", id: 1, result: value } });
const rpcError = (code: number, message: string): Reply => ({ body: { jsonrpc: "2.0", id: 1, error: { code, message } } });

describe("classify: revert reasons cannot impersonate provider limits", () => {
  it("a revert whose reason says 'quota exceeded' or 'rate limit' is deterministic, not quota/rate", () => {
    expect(classifyRpcFailure({ method: "eth_call", code: 3, message: "execution reverted: quota exceeded" }).kind).toBe("deterministic");
    expect(classifyRpcFailure({ method: "eth_call", code: -32000, message: "execution reverted: RateLimiter: limit exceeded" }).kind).toBe("deterministic");
    expect(classifyRpcFailure({ method: "eth_estimateGas", message: "execution reverted: daily request count exceeded" }).kind).toBe("deterministic");
  });

  it("an HTTP 429 is still rate limiting even if the body mentions a revert", () => {
    expect(classifyRpcFailure({ method: "eth_call", status: 429, message: "execution reverted" }).kind).toBe("rate_limited");
  });

  it("ERC-4337 bundler validation codes are deterministic (never retried, never park the bundler)", () => {
    for (const code of [-32500, -32501, -32502, -32503, -32504, -32505, -32506, -32507, -32521]) {
      expect(classifyRpcFailure({ method: "eth_sendUserOperation", code, message: "paymaster throttled" }).kind).toBe("deterministic");
    }
    expect(classifyRpcFailure({ method: "eth_estimateUserOperationGas", code: -32000, message: "AA23 reverted (or OOG)" }).kind).toBe("deterministic");
  });
});

describe("gateway: writes", () => {
  const raw = "0x02f8b00102030405";

  it("'nonce too low' after an unclear first attempt is ambiguous, not success (a different tx may have won)", async () => {
    const { gateway } = harness({ [A]: () => "hang", [B]: () => rpcError(-32000, "nonce too low") });
    gateway.registerPool(A, [B]);
    const error = await fail(gateway.call(A, "eth_sendRawTransaction", [raw]));
    expect(error).toBeInstanceOf(RpcError);
    expect(error.details.ambiguous).toBe(true);
  });

  it("'already known' after an unclear first attempt is success and returns the tx hash", async () => {
    const { gateway } = harness({ [A]: () => "hang", [B]: () => rpcError(-32000, "already known") });
    gateway.registerPool(A, [B]);
    await expect(gateway.call(A, "eth_sendRawTransaction", [raw])).resolves.toBe(keccak256(raw));
  });

  it("an idempotent UserOperation send fails over to a second bundler after a network error", async () => {
    const hash = `0x${"ab".repeat(32)}`;
    const { gateway, calls } = harness({ [A]: () => "boom", [B]: () => result(hash) });
    gateway.registerPool(A, [B]);
    await expect(gateway.call(A, "eth_sendUserOperation", [{}, "0xep"], { idempotentResult: hash })).resolves.toBe(hash);
    expect(calls.map((c) => c.url)).toEqual([A, B]);
  });

  it("an idempotent send that the second bundler already has resolves to the known hash", async () => {
    const hash = `0x${"cd".repeat(32)}`;
    const { gateway } = harness({ [A]: () => "hang", [B]: () => rpcError(-32602, "UserOperation already in mempool") });
    gateway.registerPool(A, [B]);
    await expect(gateway.call(A, "eth_sendUserOperation", [{}, "0xep"], { idempotentResult: hash })).resolves.toBe(hash);
  });

  it("a non-idempotent UserOperation send is never resent after an unclear failure", async () => {
    const { gateway, calls } = harness({ [A]: () => "boom", [B]: () => result("0x1") });
    gateway.registerPool(A, [B]);
    const error = await fail(gateway.call(A, "eth_sendUserOperation", [{}, "0xep"]));
    expect(error.details.ambiguous).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("a deterministic rejection after an unclear attempt is reported as ambiguous", async () => {
    const { gateway } = harness({ [A]: () => "hang", [B]: () => rpcError(-32500, "AA25 invalid account nonce") });
    gateway.registerPool(A, [B]);
    const error = await fail(gateway.call(A, "eth_sendUserOperation", [{}, "0xep"], { idempotentResult: "0xh" }));
    expect(error.kind).toBe("deterministic");
    expect(error.details.ambiguous).toBe(true);
  });
});

describe("gateway: head-aware log routing", () => {
  const logsFilter = (from: number, to: number) => [{ address: "0x1", fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }];

  it("keeps eth_getLogs off a member whose head is below toBlock", async () => {
    const heads: Record<string, number> = { [A]: 100, [B]: 200 };
    const { gateway, calls } = harness({
      [A]: (m) => (m === "eth_blockNumber" ? result(`0x${heads[A].toString(16)}`) : result([])),
      [B]: (m) => (m === "eth_blockNumber" ? result(`0x${heads[B].toString(16)}`) : result([{ blockNumber: "0x96", transactionHash: "0x1", topics: [], data: "0x" }]))
    });
    gateway.registerPool(A, [B]);
    await expect(gateway.probeHeads(A)).resolves.toBe(200);
    for (let i = 0; i < 5; i += 1) {
      const logs = await gateway.call(A, "eth_getLogs", logsFilter(140 + i, 150 + i), { noCache: true });
      expect(logs).toHaveLength(1);
    }
    expect(calls.filter((c) => c.method === "eth_getLogs" && c.url === A)).toHaveLength(0);
  });

  it("refuses to answer from nodes that are all behind toBlock instead of returning a silently short result", async () => {
    const { gateway } = harness({
      [A]: (m) => (m === "eth_blockNumber" ? result("0x64") : result([])),
      [B]: (m) => (m === "eth_blockNumber" ? result("0x64") : result([]))
    });
    gateway.registerPool(A, [B]);
    await gateway.probeHeads(A);
    const error = await fail(gateway.call(A, "eth_getLogs", logsFilter(90, 150)));
    expect(error).toBeInstanceOf(RpcError);
    expect(error.kind).toBe("unavailable");
  });

  it("members with unknown heads are still usable (no probe yet)", async () => {
    const { gateway } = harness({ [A]: () => result([]) });
    gateway.registerPool(A, []);
    await expect(gateway.call(A, "eth_getLogs", logsFilter(1, 2))).resolves.toEqual([]);
  });
});

describe("gateway: wrong-network members", () => {
  it("excludes a fallback that reports another chain id and shows it in status", async () => {
    const { gateway, calls } = harness({
      [A]: (m) => (m === "eth_chainId" ? result("0xaa36a7") : "boom"),
      [B]: (m) => (m === "eth_chainId" ? result("0x1") : result("0xdead"))
    });
    gateway.registerPool(A, [B], "11155111");
    await expect(gateway.verifyChainId(A, 11155111)).resolves.toEqual({ ok: 1, wrong: 1, unknown: 0 });
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).rejects.toBeInstanceOf(RpcError);
    expect(calls.filter((c) => c.url === B && c.method === "eth_getBalance")).toHaveLength(0);
    expect(gateway.status()[0].members[1].wrongChainId).toBe(1);
  });
});

describe("token bucket", () => {
  it("reports no available tokens while penalised, so the picker does not waste a breaker probe", () => {
    let t = 0;
    const bucket = new TokenBucket(10, 10, () => t);
    bucket.penalize(1_000);
    t += 500;
    expect(bucket.available()).toBe(0);
    t += 600;
    expect(bucket.available()).toBeGreaterThan(0);
  });
});

describe("webhooks: signature is bound to the webhook that owns the key", () => {
  const KEYS = { wh_sepolia: "key-sepolia", wh_base: "key-base" };
  const env = {
    ALCHEMY_WEBHOOK_ENABLED: "true",
    ALCHEMY_WEBHOOK_SIGNING_KEYS: JSON.stringify(KEYS),
    ALCHEMY_WEBHOOK_IDS: JSON.stringify({ "11155111": "wh_sepolia", "84532": "wh_base" })
  };
  const sign = (body: Buffer, key: string) => createHmac("sha256", key).update(body).digest("hex");
  function build() {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    const repository = { insertEvent: jest.fn().mockResolvedValue(true) };
    const keyStore = new WebhookKeyStore({ listRows: jest.fn().mockResolvedValue([]) } as never);
    const service = new WebhookService(repository as unknown as WebhookRepository, keyStore);
    process.env = saved;
    return { service, repository };
  }
  const body = (over: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
    webhookId: "wh_sepolia", id: "evt-1", createdAt: new Date().toISOString(),
    event: { network: "ETH_SEPOLIA", activity: [{ blockNum: "0x10", fromAddress: `0x${"a".repeat(40)}` }] }, ...over
  }));

  it("matchAlchemySigningKey names the matching webhook", () => {
    const raw = body();
    expect(matchAlchemySigningKey(raw, sign(raw, "key-base"), KEYS)).toBe("wh_base");
    expect(matchAlchemySigningKey(raw, sign(raw, "nope"), KEYS)).toBeNull();
  });

  it("rejects a body that claims webhook A but was signed with webhook B's key", async () => {
    const { service, repository } = build();
    const raw = body({ webhookId: "wh_sepolia" });
    await expect(service.ingestAlchemy(raw, sign(raw, "key-base"))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repository.insertEvent).not.toHaveBeenCalled();
  });

  it("maps the chain from the signing key, not from the body's network field", async () => {
    const { service, repository } = build();
    const raw = body({ webhookId: undefined, event: { network: "ETH_SEPOLIA", activity: [{ blockNum: "0x10" }] } });
    await service.ingestAlchemy(raw, sign(raw, "key-base"));
    expect(repository.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ chainId: 84532, webhookId: "wh_base" }));
  });

  it("acknowledges but ignores deliveries older than the retention window (replay after purge)", async () => {
    const { service, repository } = build();
    const raw = body({ createdAt: "2020-01-01T00:00:00Z" });
    await expect(service.ingestAlchemy(raw, sign(raw, "key-sepolia"))).resolves.toEqual({ status: "stale" });
    expect(repository.insertEvent).not.toHaveBeenCalled();
  });
});

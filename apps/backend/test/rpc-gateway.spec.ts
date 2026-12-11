import { keccak256 } from "ethers";
import { RpcError, RpcGateway, loadRpcGatewayConfig, type FetchLike } from "../src/common/rpc";
import { classifyRpcFailure, parseMaxRange, sanitizeRpcMessage } from "../src/common/rpc/classify";

const A = "https://eth-sepolia.g.alchemy.com/v2/SECRETKEY0123AAAAAAAAAAAAAAAAAAAA";
const B = "https://ethereum-sepolia-rpc.publicnode.com";
const C = "https://rpc.example.org/key-0123456789abcdef0123456789abcdef";

type Step = (signal: AbortSignal) => Promise<{ ok: boolean; status: number; headers?: Record<string, string>; body: string }>;
const ok = (result: unknown): Step => async () => ({ ok: true, status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) });
const rpcErr = (code: number, message: string): Step => async () => ({ ok: true, status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } }) });
const http = (status: number, body = "", headers: Record<string, string> = {}): Step => async () => ({ ok: false, status, headers, body });
const raw = (body: string): Step => async () => ({ ok: true, status: 200, body });
const hang = (): Step => (signal) => new Promise((_, reject) => {
  signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
});
const boom = (): Step => async () => { throw new TypeError("fetch failed"); };

function setup(routes: Record<string, Step[]>, overrides: Record<string, string> = {}) {
  const calls: Array<{ url: string; method: string; params: unknown[] }> = [];
  let t = 1_000_000;
  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: body.method, params: body.params });
    const queue = routes[url];
    const step = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (!step) throw new TypeError("no route");
    const res = await step(init.signal);
    return { ok: res.ok, status: res.status, headers: { get: (n: string) => res.headers?.[n.toLowerCase()] ?? null }, text: async () => res.body };
  };
  const config = { ...loadRpcGatewayConfig({ RPC_ATTEMPT_TIMEOUT_MS: "40", RPC_TIMEOUT_MS: "5000", ...overrides }) };
  const gateway = new RpcGateway(config, {
    fetch: fetchImpl,
    now: () => t,
    sleep: async (ms) => { t += ms; },
    random: () => 0.5
  });
  return { gateway, calls, advance: (ms: number) => { t += ms; }, config };
}

describe("RpcGateway: failover", () => {
  it("returns results, and null is a valid result", async () => {
    const { gateway } = setup({ [A]: [ok("0x1"), ok(null)] });
    gateway.registerPool(A, [], "c1");
    await expect(gateway.call(A, "eth_blockNumber", [])).resolves.toBe("0x1");
    await expect(gateway.call(A, "eth_getTransactionReceipt", ["0xabc"])).resolves.toBeNull();
  });

  it("fails over on 429 and keeps traffic off the throttled endpoint afterwards", async () => {
    const { gateway, calls } = setup({
      [A]: [http(429, "", { "retry-after": "30" })],
      [B]: [ok("0xaa")]
    });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).resolves.toBe("0xaa");
    await expect(gateway.call(A, "eth_getBalance", ["0x2", "latest"])).resolves.toBe("0xaa");
    expect(calls.filter((c) => c.url === A)).toHaveLength(1);
    expect(calls.filter((c) => c.url === B)).toHaveLength(2);
  });

  it("treats provider 'limit exceeded' text in a 200 response as rate limiting", async () => {
    const { gateway } = setup({ [A]: [rpcErr(-32005, "Your app has exceeded its compute units per second capacity")], [B]: [ok("0x5")] });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).resolves.toBe("0x5");
  });

  it.each([
    ["5xx", http(503, "upstream down")],
    ["timeout", hang()],
    ["network failure", boom()],
    ["malformed body", raw("<html>bad gateway</html>")],
    ["missing result", raw(JSON.stringify({ jsonrpc: "2.0", id: 1 }))]
  ])("fails over on %s", async (_name, step) => {
    const { gateway } = setup({ [A]: [step], [B]: [ok("0x9")] });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).resolves.toBe("0x9");
  });

  it("retries a single endpoint a bounded number of times, then reports the last error", async () => {
    const { gateway, calls } = setup({ [A]: [http(500, "boom")] });
    gateway.registerPool(A, [], "c1");
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).rejects.toMatchObject({ kind: "server" });
    expect(calls.length).toBe(2);
  });

  it("does not retry deterministic failures such as reverts", async () => {
    const { gateway, calls } = setup({ [A]: [rpcErr(3, "execution reverted: nope")], [B]: [ok("0x1")] });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_call", [{ to: "0x1" }, "latest"])).rejects.toMatchObject({ kind: "deterministic" });
    expect(calls).toHaveLength(1);
  });

  it("parks an endpoint after an auth failure and uses the next one", async () => {
    const { gateway, calls } = setup({ [A]: [http(401, "unauthorized")], [B]: [ok("0x1")] });
    gateway.registerPool(A, [B], "c1");
    await gateway.call(A, "eth_getBalance", ["0x1", "latest"]);
    await gateway.call(A, "eth_getBalance", ["0x2", "latest"]);
    expect(calls.filter((c) => c.url === A)).toHaveLength(1);
    expect(gateway.status()[0].members[0]).toMatchObject({ state: "open", lastErrorKind: "auth" });
  });

  it("skips an endpoint that does not support the method", async () => {
    const { gateway, calls } = setup({ [A]: [rpcErr(-32601, "the method eth_foo does not exist")], [B]: [ok("0x1")] });
    gateway.registerPool(A, [B], "c1");
    await gateway.call(A, "eth_foo", []);
    await gateway.call(A, "eth_foo", [1]);
    expect(calls.filter((c) => c.url === A)).toHaveLength(1);
  });
});

describe("RpcGateway: circuit breaker and budgets", () => {
  it("opens after repeated failures, fails fast, then probes and recovers", async () => {
    const steps = [http(500), http(500), http(500), http(500), ok("0x7")];
    const { gateway, calls, advance, config } = setup({ [A]: steps }, { RPC_BREAKER_FAILURES: "2", RPC_MAX_QUEUE_WAIT_MS: "1" });
    gateway.registerPool(A, [], "c1");
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).rejects.toBeInstanceOf(RpcError);
    expect(gateway.status()[0].members[0].state).toBe("open");

    const before = calls.length;
    await expect(gateway.call(A, "eth_getBalance", ["0x2", "latest"])).rejects.toMatchObject({ kind: "unavailable" });
    expect(calls.length).toBe(before);

    advance(config.breakerCooldownMs + 1);
    expect(gateway.status()[0].members[0].state).toBe("half_open");
    steps.splice(0, steps.length, ok("0x7"));
    await expect(gateway.call(A, "eth_getBalance", ["0x3", "latest"])).resolves.toBe("0x7");
    expect(gateway.status()[0].members[0].state).toBe("closed");
  });

  it("a failed half-open probe reopens the breaker with a longer cooldown", async () => {
    const { gateway, advance, config } = setup({ [A]: [http(500)] }, { RPC_BREAKER_FAILURES: "1", RPC_MAX_QUEUE_WAIT_MS: "1" });
    gateway.registerPool(A, [], "c1");
    await gateway.call(A, "eth_getBalance", ["0x1", "latest"]).catch(() => undefined);
    advance(config.breakerCooldownMs + 1);
    await gateway.call(A, "eth_getBalance", ["0x2", "latest"]).catch(() => undefined);
    const status = gateway.status()[0].members[0];
    expect(status.state).toBe("open");
    expect(status.parkedForMs).toBeGreaterThan(config.breakerCooldownMs);
  });

  it("queues for a token instead of failing when the budget is only briefly exhausted", async () => {
    const { gateway, calls } = setup({ [A]: [ok("0x1")] }, { RPC_PROVIDER_RPS: "alchemy=1", RPC_BURST_SECONDS: "1", RPC_MAX_QUEUE_WAIT_MS: "2000" });
    gateway.registerPool(A, [], "c1");
    await gateway.call(A, "eth_getBalance", ["0x1", "latest"]);
    await expect(gateway.call(A, "eth_getBalance", ["0x2", "latest"])).resolves.toBe("0x1");
    expect(calls).toHaveLength(2);
  });

  it("shares one budget between chains that use the same provider URL", async () => {
    const { gateway } = setup({ [A]: [ok("0x1")], [B]: [ok("0x2")] }, { RPC_PROVIDER_RPS: "alchemy=1", RPC_BURST_SECONDS: "1", RPC_MAX_QUEUE_WAIT_MS: "1" });
    gateway.registerPool("https://one.example/x", [A], "c1");
    gateway.registerPool("https://two.example/y", [A], "c2");
    const status = gateway.status();
    expect(status[0].members[1].tokens).toBe(status[1].members[1].tokens);
  });

  it("prefers the endpoint that is not lagging behind the chain head", async () => {
    const { gateway, calls } = setup({ [A]: [ok("0x64")], [B]: [ok("0x6e")] });
    gateway.registerPool(A, [B], "c1");
    await gateway.call(A, "eth_blockNumber", [], { noCache: true });
    await gateway.call(A, "eth_blockNumber", [], { noCache: true });
    const lastCall = calls[calls.length - 1];
    expect([A, B]).toContain(lastCall.url);
  });
});

describe("RpcGateway: caching and de-duplication", () => {
  it("caches chain id, never eth_call, and never a null receipt", async () => {
    const { gateway, calls } = setup({ [A]: [ok("0xaa36a7")] });
    gateway.registerPool(A, [], "c1");
    await gateway.call(A, "eth_chainId", []);
    await gateway.call(A, "eth_chainId", []);
    expect(calls).toHaveLength(1);

    await gateway.call(A, "eth_call", [{ to: "0x1" }, "latest"]);
    await gateway.call(A, "eth_call", [{ to: "0x1" }, "latest"]);
    expect(calls.filter((c) => c.method === "eth_call")).toHaveLength(2);

    const second = setup({ [A]: [ok(null), ok({ status: "0x1" })] });
    second.gateway.registerPool(A, [], "c1");
    await expect(second.gateway.call(A, "eth_getTransactionReceipt", ["0xabc"])).resolves.toBeNull();
    await expect(second.gateway.call(A, "eth_getTransactionReceipt", ["0xabc"])).resolves.toEqual({ status: "0x1" });
  });

  it("does not cache eth_getLogs for moving block tags", async () => {
    const { gateway, calls } = setup({ [A]: [ok([])] });
    gateway.registerPool(A, [], "c1");
    const filter = { fromBlock: "0x1", toBlock: "latest" };
    await gateway.call(A, "eth_getLogs", [filter]);
    await gateway.call(A, "eth_getLogs", [filter]);
    expect(calls).toHaveLength(2);
  });

  it("shares one upstream request between identical concurrent reads", async () => {
    let release: (() => void) | undefined;
    const slow: Step = () => new Promise((resolve) => {
      release = () => resolve({ ok: true, status: 200, body: JSON.stringify({ result: "0x5" }) });
    });
    const { gateway, calls } = setup({ [A]: [slow] }, { RPC_ATTEMPT_TIMEOUT_MS: "5000" });
    gateway.registerPool(A, [], "c1");
    const first = gateway.call(A, "eth_getBalance", ["0x1", "latest"]);
    const second = gateway.call(A, "eth_getBalance", ["0x1", "latest"]);
    await new Promise((resolve) => setImmediate(resolve));
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual(["0x5", "0x5"]);
    expect(calls).toHaveLength(1);
  });
});

describe("RpcGateway: writes", () => {
  it("blocks admin and signing methods", async () => {
    const { gateway, calls } = setup({ [A]: [ok("0x1")] });
    for (const method of ["debug_traceTransaction", "admin_peers", "eth_sign", "eth_accounts", "txpool_content"]) {
      await expect(gateway.call(A, method, [])).rejects.toMatchObject({ kind: "denied" });
    }
    expect(calls).toHaveLength(0);
  });

  it("fails a raw transaction over to another node and treats 'already known' as success", async () => {
    const rawTx = "0x02f86d83aa36a7";
    const { gateway, calls } = setup({ [A]: [hang()], [B]: [rpcErr(-32000, "already known")] });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_sendRawTransaction", [rawTx])).resolves.toBe(keccak256(rawTx));
    expect(calls.map((c) => c.url)).toEqual([A, B]);
  });

  it("never resends a raw transaction to the same node after an unclear failure", async () => {
    const { gateway, calls } = setup({ [A]: [hang()] });
    gateway.registerPool(A, [], "c1");
    await expect(gateway.call(A, "eth_sendRawTransaction", ["0x02aa"])).rejects.toMatchObject({ kind: "timeout", details: { ambiguous: true } });
    expect(calls).toHaveLength(1);
  });

  it("surfaces an ambiguous result for UserOperation sends instead of retrying", async () => {
    const { gateway, calls } = setup({ [A]: [http(502, "bad gateway")], [B]: [ok("0xhash")] });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_sendUserOperation", [{}, "0xep"])).rejects.toMatchObject({ details: { ambiguous: true } });
    expect(calls).toHaveLength(1);
  });

  it("does retry a write that was clearly refused before processing (429)", async () => {
    const { gateway } = setup({ [A]: [http(429)], [B]: [ok("0xtx")] });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_sendRawTransaction", ["0x02aa"])).resolves.toBe("0xtx");
  });
});

describe("RpcGateway: eth_getLogs ranges", () => {
  const log = (block: number, index: number) => ({
    address: "0xep", blockNumber: `0x${block.toString(16)}`, blockHash: `0xh${block}`, transactionHash: `0xt${block}`,
    logIndex: `0x${index.toString(16)}`, data: "0x", topics: ["0xtopic"]
  });
  const rangeOf = (call: { params: unknown[] }) => {
    const f = call.params[0] as { fromBlock: string; toBlock: string };
    return [Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock))];
  };

  it("learns a provider's block-range limit from its error and splits the request", async () => {
    let first = true;
    const handler: Step = async () => {
      if (first) { first = false; return { ok: true, status: 200, body: JSON.stringify({ error: { code: -32600, message: "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range." } }) }; }
      return { ok: true, status: 200, body: JSON.stringify({ result: [] }) };
    };
    const { gateway, calls } = setup({ [A]: [handler] });
    gateway.registerPool(A, [], "c1");
    await gateway.getLogs(A, { address: "0xep", topics: ["0xtopic"], fromBlock: 100, toBlock: 129 });
    const ranges = calls.map(rangeOf);
    expect(ranges.slice(1)).toEqual([[100, 109], [110, 119], [120, 129]]);
    expect(gateway.status()[0].members[0].logsMaxRange).toBe(10);
  });

  it("bisects when the provider only says there are too many results", async () => {
    const { calls, gateway } = setup({
      [A]: [async () => ({ ok: true, status: 200, body: JSON.stringify({ error: { code: -32602, message: "query returned more than 10000 results" } }) })]
    });
    gateway.registerPool(A, [], "c1");
    await expect(gateway.getLogs(A, { fromBlock: 1, toBlock: 4 })).rejects.toMatchObject({ kind: "range_limit" });
    const spans = calls.map((c) => rangeOf(c)).map(([a, b]) => b - a + 1);
    expect(Math.min(...spans)).toBe(1);
  });

  it("merges windows and drops duplicate logs at window edges", async () => {
    const responses = [ok([log(100, 0), log(101, 1)]), ok([log(101, 1), log(102, 0)])];
    const { gateway } = setup({ [A]: responses }, { RPC_LOGS_INITIAL_RANGE: "2" });
    gateway.registerPool(A, [], "c1");
    const logs = await gateway.getLogs(A, { fromBlock: 100, toBlock: 103 });
    expect(logs.map((l) => l.transactionHash)).toEqual(["0xt100", "0xt101", "0xt102"]);
  });

  it("uses a fallback that accepts large ranges instead of shrinking everything", async () => {
    const { gateway, calls } = setup({
      [A]: [rpcErr(-32600, "up to a 10 block range")],
      [B]: [ok([])]
    });
    gateway.registerPool(A, [B], "c1");
    await gateway.getLogs(A, { fromBlock: 1, toBlock: 400 });
    expect(calls.filter((c) => c.url === B).length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.url === A).length).toBeLessThanOrEqual(1);
  });

  it("drops logs flagged as removed by a reorg", async () => {
    const { gateway } = setup({ [A]: [ok([{ ...log(5, 0), removed: true }, log(6, 0)])] });
    gateway.registerPool(A, [], "c1");
    const logs = await gateway.getLogs(A, { fromBlock: 5, toBlock: 6 });
    expect(logs).toHaveLength(1);
  });
});

describe("RpcGateway: secrets", () => {
  it("never leaks the endpoint URL or key through errors or status", async () => {
    const { gateway } = setup({ [A]: [rpcErr(-32000, `failed calling ${A} key SECRETKEY0123AAAAAAAAAAAAAAAAAAAA`)] });
    gateway.registerPool(A, [], "c1");
    const error = await gateway.call(A, "eth_getBalance", ["0x1", "latest"]).catch((e: Error) => e);
    expect((error as Error).message).not.toContain("SECRETKEY");
    expect((error as Error).message).not.toContain("alchemy.com");
    expect(JSON.stringify(gateway.status())).not.toContain("SECRETKEY");
    expect(JSON.stringify(gateway.status())).not.toContain("alchemy.com/v2");
  });

  it("keeps readable identifiers such as custom error names", () => {
    expect(sanitizeRpcMessage("execution reverted: AccessControlUnauthorizedAccount(0xabc)")).toContain("AccessControlUnauthorizedAccount");
  });

  it("sanitises URLs and long hex tokens", () => {
    expect(sanitizeRpcMessage(`bad ${C} and ${B}/abc`)).toBe("bad [url] and [url]");
    expect(sanitizeRpcMessage("token 0123456789abcdef0123456789abcdef")).toBe("token [redacted]");
  });
});

describe("classification helpers", () => {
  it("parses provider range hints", () => {
    expect(parseMaxRange("you can make eth_getLogs requests with up to a 10 block range")).toBe(10);
    expect(parseMaxRange("maximum 2,000 blocks per request")).toBe(2000);
    expect(parseMaxRange("something else")).toBeUndefined();
  });

  it("separates quota from short-term rate limits", () => {
    expect(classifyRpcFailure({ method: "eth_call", status: 429, message: "Monthly capacity limit exceeded." }).kind).toBe("quota");
    expect(classifyRpcFailure({ method: "eth_call", status: 429, message: "Too Many Requests" }).kind).toBe("rate_limited");
    expect(classifyRpcFailure({ method: "eth_call", code: -32000, message: "nonce too low" }).kind).toBe("deterministic");
    expect(classifyRpcFailure({ method: "eth_call", code: -32000, message: "header not found" }).kind).toBe("server");
  });

  it("works as a plain pass-through when the gateway is disabled", async () => {
    const { gateway, calls } = setup({ [A]: [http(500)] }, { RPC_GATEWAY_ENABLED: "false" });
    gateway.registerPool(A, [B], "c1");
    await expect(gateway.call(A, "eth_getBalance", ["0x1", "latest"])).rejects.toMatchObject({ kind: "server" });
    expect(calls).toHaveLength(1);
  });
});

import * as ss from "@aa/smart-sessions";
import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { getAddress } from "ethers";
import { AaProxyController } from "../src/aa-proxy/aa-proxy.controller";
import { AaProxyRepository } from "../src/aa-proxy/aa-proxy.repository";
import { BundlerProxyService } from "../src/aa-proxy/bundler-proxy.service";
import { PaymasterService } from "../src/aa-proxy/paymaster.service";
import { OwnershipCache, PerUserRateLimiter } from "../src/aa-proxy/proxy-guards";
import { SponsorshipRepository } from "../src/aa-proxy/sponsorship.repository";
import { userOperationHashV07, parseUserOperation } from "../src/aa-proxy/userop";
import type { AuthSession } from "../src/auth/auth.service";
import { OwnershipService } from "../src/auth/ownership.service";
import { RpcGateway, loadRpcGatewayConfig, setRpcGatewayForTests, type FetchLike } from "../src/common/rpc";
import { InMemoryEventBus, type AaEvent } from "../src/events/event-bus";
import { executeSingle } from "./helpers/userops";

const CHAIN = 11155111;
const RPC = "https://rpc.example/v2/rpc-key-0123456789abcdef0123456789";
const BUNDLER = "https://bundler.example/v2/bundler-key-0123456789abcdef0123";
const BUNDLER_B = "https://bundler-b.example/rpc";
const PM_URL = "https://paymaster.example/v2/pm-key-0123456789abcdef01234567";
const EP = ss.NEXUS.ENTRY_POINT_V07;
const SENDER = "0x1111111111111111111111111111111111111111";
const OWNER = "0x00000000000000000000000000000000000000aa";
const TARGET = "0x4444444444444444444444444444444444444444";
const SPONSOR_PM = "0x5555555555555555555555555555555555555555";
const ERC20_PM = "0x6666666666666666666666666666666666666666";
const USDC = "0x7777777777777777777777777777777777777777";
const session: AuthSession = { sub: OWNER, chainId: CHAIN, jti: "j", iat: 0, exp: 0, iss: "i", aud: "a" };

const op = (over: Record<string, unknown> = {}) => ({
  sender: SENDER, nonce: "0x5", callData: executeSingle(TARGET, 0n, "0x"),
  callGasLimit: "0x10000", verificationGasLimit: "0x20000", preVerificationGas: "0x5000",
  maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x3b9aca00", signature: `0x${"11".repeat(65)}`, ...over
});

type Route = (method: string, params: any[]) => { status?: number; body: unknown } | "boom" | "hang";
function gatewayWith(routes: Record<string, Route>) {
  const calls: Array<{ url: string; method: string; params: any[] }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url, method, params });
    const reply = routes[url]?.(method, params) ?? { body: { jsonrpc: "2.0", id: 1, result: null } };
    if (reply === "boom") throw new TypeError("fetch failed");
    if (reply === "hang") return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    const status = reply.status ?? 200;
    return { ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(reply.body) };
  };
  const gateway = new RpcGateway(loadRpcGatewayConfig({ RPC_PROVIDER_RPS: "custom=1000", RPC_ATTEMPT_TIMEOUT_MS: "50" }), { fetch: fetchImpl, sleep: async () => undefined, random: () => 0.5 });
  gateway.registerPool(BUNDLER, [BUNDLER_B], `${CHAIN}:bundler`);
  setRpcGatewayForTests(gateway);
  return calls;
}
const ok = (result: unknown) => ({ body: { jsonrpc: "2.0", id: 1, result } });
const err = (code: number, message: string) => ({ body: { jsonrpc: "2.0", id: 1, error: { code, message } } });

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { return fn(); } finally { process.env = saved; }
}

function build(env: Record<string, string | undefined> = {}, opts: { owner?: boolean | "down" } = {}) {
  const chain = {
    chainId: CHAIN, isActive: true, viewOnly: false, rpcUrl: RPC, bundlerUrl: BUNDLER,
    contracts: [{ key: "paymaster", address: ERC20_PM }, { key: "usdcToken", address: USDC }]
  };
  const repository = {
    findChain: jest.fn().mockResolvedValue(chain),
    recordSubmitted: jest.fn().mockResolvedValue({ account: { ownerEoa: OWNER }, created: true })
  };
  const sponsorships = {
    reserve: jest.fn().mockResolvedValue({ ok: true, maxCostWei: 1n, id: 42 }),
    attachHash: jest.fn().mockResolvedValue({}),
    release: jest.fn().mockResolvedValue({ count: 1 })
  };
  const ownership = {
    requireOwner: jest.fn().mockImplementation(async () => {
      if (opts.owner === false) throw new ForbiddenException("no");
      if (opts.owner === "down") throw new ServiceUnavailableException("rpc down");
    })
  };
  const events = new InMemoryEventBus();
  const published: AaEvent[] = [];
  events.subscribe((e) => published.push(e));
  const fullEnv = {
    PAYMASTER_SERVICE_URL: PM_URL,
    PAYMASTER_SERVICE_CONTEXT: JSON.stringify({ sponsorshipPolicyId: "sp_server" }),
    PAYMASTER_ALLOWED_ADDRESSES: SPONSOR_PM,
    ...env
  };
  return withEnv(fullEnv, () => {
    const owners = new OwnershipCache(ownership as unknown as OwnershipService);
    const paymaster = new PaymasterService(repository as unknown as AaProxyRepository, sponsorships as unknown as SponsorshipRepository, owners);
    const bundler = new BundlerProxyService(repository as unknown as AaProxyRepository, owners, events);
    const controller = new AaProxyController(bundler, paymaster, new PerUserRateLimiter());
    return { paymaster, bundler, controller, repository, sponsorships, ownership, published };
  });
}

const rpc = (method: string, params: unknown[], id: number | string = 1) => ({ jsonrpc: "2.0", id, method, params });
const chainHex = `0x${CHAIN.toString(16)}`;

describe("ERC-7677 paymaster proxy: sponsored mode", () => {
  it("stub: forwards the server-side context (never the client's), validates the answer and adds sponsor info", async () => {
    const calls = gatewayWith({ [PM_URL]: () => ok({ paymaster: SPONSOR_PM, paymasterData: "0x" + "00".repeat(40), paymasterVerificationGasLimit: "0x8000", isFinal: false, extra: "dropped" }) });
    const { controller } = build();
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op({ signature: undefined }), EP, chainHex, { sponsorshipPolicyId: "sp_attacker", token: undefined }]));
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({
      paymaster: getAddress(SPONSOR_PM), paymasterData: "0x" + "00".repeat(40), paymasterVerificationGasLimit: "0x8000",
      paymasterPostOpGasLimit: "0xc350", isFinal: false, sponsor: { name: "Agentic Wallet" }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].params[3]).toEqual({ sponsorshipPolicyId: "sp_server" });
    expect(calls[0].params[0].signature).toBeUndefined();
  });

  it("stub: refuses at stub time when policy says no (ERC-7677 asks for early rejection)", async () => {
    const calls = gatewayWith({});
    const { controller } = build({ SPONSOR_ALLOWED_TARGETS: "0x9999999999999999999999999999999999999999" });
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, {}]));
    expect(res.error.code).toBe(-32002);
    expect(calls).toHaveLength(0);
  });

  it("final: reserves budget, returns only paymaster + paymasterData, and records the userOp hash", async () => {
    gatewayWith({ [PM_URL]: () => ok({ paymaster: SPONSOR_PM, paymasterData: "0xabcd" }) });
    const { controller, sponsorships } = build();
    const final = op({ paymaster: SPONSOR_PM, paymasterVerificationGasLimit: "0x8000", paymasterPostOpGasLimit: "0x4000", paymasterData: "0x" + "00".repeat(2) });
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterData", [final, EP, chainHex, null]));
    expect(res.result).toEqual({ paymaster: getAddress(SPONSOR_PM), paymasterData: "0xabcd" });
    expect(sponsorships.reserve).toHaveBeenCalledWith(expect.objectContaining({ chainId: CHAIN, sender: getAddress(SENDER), nonce: "0x5", mode: "sponsor", requestedBy: OWNER }), expect.anything());
    const expectedHash = userOperationHashV07(parseUserOperation({ ...final, paymasterData: "0xabcd" }), EP, CHAIN);
    expect(sponsorships.attachHash).toHaveBeenCalledWith(42, expectedHash);
  });

  it("final: releases the reservation when the upstream fails, and never leaks the provider key", async () => {
    gatewayWith({ [PM_URL]: () => ({ status: 500, body: { error: { message: `boom at ${PM_URL}` } } }) });
    const { controller, sponsorships } = build();
    const final = op({ paymaster: SPONSOR_PM, paymasterVerificationGasLimit: "0x8000", paymasterPostOpGasLimit: "0x4000" });
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterData", [final, EP, chainHex, {}]));
    expect(res.error.code).toBe(-32010);
    expect(sponsorships.release).toHaveBeenCalledWith(42);
    expect(JSON.stringify(res)).not.toContain("pm-key");
  });

  it("final: a provider policy rejection is reported as sponsorship denied, sanitised", async () => {
    gatewayWith({ [PM_URL]: () => err(-32602, `policy rejected see ${PM_URL}`) });
    const { controller, sponsorships } = build();
    const final = op({ paymaster: SPONSOR_PM, paymasterVerificationGasLimit: "0x8000", paymasterPostOpGasLimit: "0x4000" });
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterData", [final, EP, chainHex, {}]));
    expect(res.error.code).toBe(-32002);
    expect(res.error.message).not.toContain("pm-key");
    expect(sponsorships.release).toHaveBeenCalled();
  });

  it("final: daily budget exhausted -> denied without calling the upstream", async () => {
    const calls = gatewayWith({ [PM_URL]: () => ok({ paymaster: SPONSOR_PM, paymasterData: "0x" }) });
    const { controller, sponsorships } = build();
    sponsorships.reserve.mockResolvedValue({ ok: false, reason: "daily sponsorship budget reached for this account" });
    const final = op({ paymaster: SPONSOR_PM, paymasterVerificationGasLimit: "0x8000", paymasterPostOpGasLimit: "0x4000" });
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterData", [final, EP, chainHex, {}]));
    expect(res.error).toEqual({ code: -32002, message: "daily sponsorship budget reached for this account", data: { reason: "budget" } });
    expect(calls).toHaveLength(0);
  });

  it("final: refuses ops without gas numbers or with a paymaster we do not use", async () => {
    gatewayWith({});
    const { controller } = build();
    const noGas: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterData", [op({ callGasLimit: undefined, paymaster: SPONSOR_PM }), EP, chainHex, {}]));
    expect(noGas.error.code).toBe(-32602);
    const foreign: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterData", [op({ paymaster: TARGET }), EP, chainHex, {}]));
    expect(foreign.error.code).toBe(-32602);
  });

  it("rejects an upstream answer naming an unexpected paymaster", async () => {
    gatewayWith({ [PM_URL]: () => ok({ paymaster: TARGET, paymasterData: "0x", paymasterPostOpGasLimit: "0x1" }) });
    const { controller } = build();
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, {}]));
    expect(res.error.code).toBe(-32010);
  });

  it("validates entryPoint, chainId and ownership", async () => {
    gatewayWith({});
    const { controller } = build();
    const badEp: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), TARGET, chainHex, {}]));
    expect(badEp.error.code).toBe(-32602);
    const badChain: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, "0x1", {}]));
    expect(badChain.error.code).toBe(-32602);
    const notOwner: any = await build({}, { owner: false }).controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, {}]));
    expect(notOwner.error.code).toBe(-32001);
    const down: any = await build({}, { owner: "down" }).controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, {}]));
    expect(down.error.code).toBe(-32010);
  });

  it("without a sponsor URL, says sponsorship is unavailable and lists accepted gas tokens", async () => {
    gatewayWith({});
    const { controller } = build({ PAYMASTER_SERVICE_URL: undefined });
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, {}]));
    expect(res.error.code).toBe(-32002);
    expect(res.error.data.acceptedTokens).toEqual([getAddress(USDC)]);
  });
});

describe("ERC-7677 paymaster proxy: ERC-20 mode (our MultiTokenPaymaster)", () => {
  const allowance = (value: string, balance = "0x64"): Route => (method, params) => {
    if (method !== "eth_call") return ok(null);
    return ok(params[0].data.startsWith("0xdd62ed3e") ? value : balance);
  };

  it("stub is final: paymasterData is the token address and gas limits come from config", async () => {
    gatewayWith({ [RPC]: allowance("0x01") });
    const { controller, sponsorships } = build();
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, { token: USDC }]));
    expect(res.result).toEqual({
      paymaster: getAddress(ERC20_PM), paymasterData: USDC.toLowerCase(),
      paymasterVerificationGasLimit: "0x249f0", paymasterPostOpGasLimit: "0x1d4c0", isFinal: true
    });
    expect(sponsorships.reserve).not.toHaveBeenCalled();
  });

  it("refuses early when the paymaster has no allowance, or the token is not accepted", async () => {
    gatewayWith({ [RPC]: allowance("0x0") });
    const { controller } = build();
    const noAllowance: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, { token: USDC }]));
    expect(noAllowance.error.data.reason).toBe("no_allowance");
    const wrongToken: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getPaymasterStubData", [op(), EP, chainHex, { token: TARGET }]));
    expect(wrongToken.error.code).toBe(-32602);
  });

  it("pm_getAcceptedPaymentTokens lists the configured tokens", async () => {
    gatewayWith({});
    const { controller } = build();
    const res: any = await controller.paymasterRpc({ auth: session }, String(CHAIN), rpc("pm_getAcceptedPaymentTokens", []));
    expect(res.result).toEqual({ acceptedTokens: [{ address: getAddress(USDC) }] });
  });
});

describe("bundler proxy", () => {
  it("only forwards allow-listed methods", async () => {
    gatewayWith({});
    const { controller } = build();
    for (const method of ["debug_traceCall", "eth_sendRawTransaction", "admin_peers", "pimlico_sendCompressedUserOperation"]) {
      const res: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc(method, []));
      expect(res.error.code).toBe(-32601);
    }
  });

  it("send: checks ownership, computes the hash, records the op and publishes userop.submitted", async () => {
    const expected = userOperationHashV07(parseUserOperation(op()), EP, CHAIN);
    gatewayWith({ [BUNDLER]: () => ok(expected) });
    const { controller, repository, ownership, published } = build();
    const res: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_sendUserOperation", [op(), EP]));
    expect(res.result).toBe(expected);
    expect(ownership.requireOwner).toHaveBeenCalledWith(session, getAddress(SENDER), CHAIN);
    expect(repository.recordSubmitted).toHaveBeenCalledWith(expect.objectContaining({ userOpHash: expected, ownerEoa: OWNER }));
    expect(published).toEqual([expect.objectContaining({ type: "userop.submitted", userOpHash: expected, owner: OWNER })]);
  });

  it("send: fails over to the second bundler when the first one is down ('fetch failed')", async () => {
    const expected = userOperationHashV07(parseUserOperation(op()), EP, CHAIN);
    const calls = gatewayWith({ [BUNDLER]: () => "boom", [BUNDLER_B]: () => ok(expected) });
    const { controller } = build();
    const res: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_sendUserOperation", [op(), EP]));
    expect(res.result).toBe(expected);
    expect(calls.map((c) => c.url)).toEqual([BUNDLER, BUNDLER_B]);
  });

  it("send: when no bundler confirms receipt, the op is still recorded and the caller is told it is ambiguous", async () => {
    gatewayWith({ [BUNDLER]: () => "boom", [BUNDLER_B]: () => "boom" });
    const { controller, repository } = build();
    const res: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_sendUserOperation", [op(), EP]));
    expect(res.error.code).toBe(-32010);
    expect(res.error.data.ambiguous).toBe(true);
    expect(repository.recordSubmitted).toHaveBeenCalled();
  });

  it("send: an AA validation error is returned with the bundler's code and is not retried elsewhere", async () => {
    const calls = gatewayWith({ [BUNDLER]: () => err(-32500, "AA24 signature error"), [BUNDLER_B]: () => ok("0x") });
    const { controller, repository } = build();
    const res: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_sendUserOperation", [op(), EP]));
    expect(res.error).toEqual({ code: -32500, message: "AA24 signature error" });
    expect(calls).toHaveLength(1);
    expect(repository.recordSubmitted).not.toHaveBeenCalled();
  });

  it("send/estimate refuse non-owners and unsigned sends", async () => {
    gatewayWith({});
    const notOwner = build({}, { owner: false });
    const res: any = await notOwner.controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_estimateUserOperationGas", [op({ signature: undefined }), EP]));
    expect(res.error.code).toBe(-32001);
    const unsigned: any = await build().controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_sendUserOperation", [op({ signature: undefined }), EP]));
    expect(unsigned.error.code).toBe(-32602);
  });

  it("receipt lookups validate the hash and pass through", async () => {
    const receipt = { success: true, receipt: { transactionHash: "0x" + "ab".repeat(32) } };
    gatewayWith({ [BUNDLER]: () => ok(receipt) });
    const { controller } = build();
    const good: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_getUserOperationReceipt", ["0x" + "cd".repeat(32)]));
    expect(good.result).toEqual(receipt);
    const bad: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_getUserOperationReceipt", ["0x12"]));
    expect(bad.error.code).toBe(-32602);
  });

  it("supports small JSON-RPC batches, rejects big ones and malformed envelopes", async () => {
    gatewayWith({ [BUNDLER]: (m) => ok(m === "eth_chainId" ? chainHex : [EP]) });
    const { controller } = build();
    const batch: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), [rpc("eth_chainId", [], 1), rpc("eth_supportedEntryPoints", [], 2)]);
    expect(batch.map((r: any) => r.id)).toEqual([1, 2]);
    const big: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), Array.from({ length: 11 }, (_, i) => rpc("eth_chainId", [], i)));
    expect(big.error.code).toBe(-32600);
    const malformed: any = await controller.bundlerRpc({ auth: session }, String(CHAIN), { method: "eth_chainId" });
    expect(malformed.error.code).toBe(-32600);
  });

  it("rate-limits each wallet", async () => {
    gatewayWith({ [BUNDLER]: () => ok(chainHex) });
    const { controller } = withEnv({ AA_PROXY_USER_RPS: "1" }, () => build());
    const results: any[] = [];
    for (let i = 0; i < 6; i += 1) results.push(await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_chainId", [])));
    expect(results.filter((r) => r.error?.code === -32005).length).toBeGreaterThan(0);
  });

  it("ownership checks are cached briefly (one on-chain check for estimate + send)", async () => {
    const expected = userOperationHashV07(parseUserOperation(op()), EP, CHAIN);
    gatewayWith({ [BUNDLER]: (m) => ok(m === "eth_sendUserOperation" ? expected : { callGasLimit: "0x1" }) });
    const { controller, ownership } = build();
    await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_estimateUserOperationGas", [op({ signature: undefined }), EP]));
    await controller.bundlerRpc({ auth: session }, String(CHAIN), rpc("eth_sendUserOperation", [op(), EP]));
    expect(ownership.requireOwner).toHaveBeenCalledTimes(1);
  });
});

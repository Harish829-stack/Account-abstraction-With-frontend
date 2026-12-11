import { ForbiddenException, NotFoundException, BadRequestException } from "@nestjs/common";
import { Interface, getAddress } from "ethers";
import { TtlCache } from "../src/common/ttl-cache";

const aggregate3 = jest.fn();
const jsonRpcCall = jest.fn();
jest.mock("../src/common/multicall", () => ({ ...jest.requireActual("../src/common/multicall"), aggregate3: (...args: unknown[]) => aggregate3(...args) }));
jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: (...args: unknown[]) => jsonRpcCall(...args) }));

import { ChainReadsController } from "../src/chain-reads/chain-reads.controller";
import { ChainReadsService } from "../src/chain-reads/chain-reads.service";

const OWNER = getAddress("0x00000000000000000000000000000000000000aa");
const ACCOUNT = getAddress("0x00000000000000000000000000000000000000a1");
const USDC = getAddress("0x00000000000000000000000000000000000000c1");
const SMART_SESSIONS = "0x00000000008bDABA73cD9815d79069c247Eb4bDA";
const OTHER_MODULE = getAddress("0x00000000000000000000000000000000000000d1");
const CHAIN = 84532;

const ACCOUNT_ABI = new Interface(["function getValidatorsPaginated(address cursor, uint256 size) view returns (address[] array, address next)"]);
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const SENTINEL = "0x0000000000000000000000000000000000000001";

function build(row: { ownerEoa: string } | null = { ownerEoa: OWNER }) {
  const repo = {
    findChainWithContracts: jest.fn(async () => ({ isActive: true, rpcUrl: "http://rpc", contracts: [{ key: "usdcToken", address: USDC }] })),
    findSmartAccount: jest.fn(async () => row)
  };
  const service = new ChainReadsService(repo as never);
  return { service, repo, controller: new ChainReadsController(service, repo as never) };
}
const req = (sub: string) => ({ auth: { sub: sub.toLowerCase(), chainId: CHAIN } }) as never;

beforeEach(() => { aggregate3.mockReset(); jsonRpcCall.mockReset(); });

describe("TtlCache", () => {
  it("shares one load between concurrent callers and reuses it for the ttl", async () => {
    let t = 0;
    const cache = new TtlCache(10, () => t);
    let loads = 0;
    const loader = async () => { loads += 1; await Promise.resolve(); return "v"; };
    await Promise.all([cache.get("k", 1000, loader), cache.get("k", 1000, loader)]);
    await cache.get("k", 1000, loader);
    expect(loads).toBe(1);
    t = 1500;
    await cache.get("k", 1000, loader);
    expect(loads).toBe(2);
  });
  it("ttl 0 only shares a running load, and failures are not cached", async () => {
    const cache = new TtlCache();
    let loads = 0;
    await cache.get("n", 0, async () => { loads += 1; return 1; });
    await cache.get("n", 0, async () => { loads += 1; return 1; });
    expect(loads).toBe(2);
    await expect(cache.get("f", 1000, async () => { throw new Error("x"); })).rejects.toThrow("x");
    expect(await cache.get("f", 1000, async () => "ok")).toBe("ok");
  });
});

describe("account state", () => {
  function mockBatch(validators: string[]) {
    aggregate3.mockResolvedValue({
      block: 123,
      results: [
        { success: true, returnData: word(7n) }, // EntryPoint deposit
        { success: true, returnData: ACCOUNT_ABI.encodeFunctionResult("getValidatorsPaginated", [validators, SENTINEL]) },
        { success: true, returnData: word(5n) }, // owner ETH
        { success: true, returnData: word(9n) } // owner USDC
      ]
    });
  }

  it("answers modules, deposit and owner balances from ONE batched call, and reuses it inside the ttl", async () => {
    mockBatch([OTHER_MODULE, getAddress(SMART_SESSIONS)]);
    const { controller } = build();
    const first = await controller.accountState(ACCOUNT, req(OWNER), String(CHAIN));
    expect(first).toMatchObject({
      asOfBlock: 123, entryPointDepositWei: "7",
      modules: { ok: true, hasSessionKey: true, rawValidators: [OTHER_MODULE, getAddress(SMART_SESSIONS)] },
      owner: { address: OWNER, ethWei: "5", usdcWei: "9", isMultisigOwner: false }
    });
    await controller.accountState(ACCOUNT, req(OWNER), String(CHAIN));
    expect(aggregate3).toHaveBeenCalledTimes(1);
    expect(jsonRpcCall).not.toHaveBeenCalled();
  });

  it("marks modules not ok (instead of throwing) for an account without code", async () => {
    aggregate3.mockResolvedValue({ block: 1, results: [{ success: true, returnData: word(0n) }, { success: true, returnData: "0x" }, { success: true, returnData: word(0n) }, { success: true, returnData: word(0n) }] });
    const out = await build().controller.accountState(ACCOUNT, req(OWNER), String(CHAIN));
    expect(out.modules).toEqual({ ok: false, rawValidators: [], hasSessionKey: false });
  });

  it("falls back to single reads when Multicall3 is not available", async () => {
    aggregate3.mockResolvedValue(undefined);
    jsonRpcCall.mockImplementation(async (_url: string, method: string, params: unknown[]) => {
      if (method === "eth_getBalance") return "0x5";
      const { data } = params[0] as { data: string };
      if (data.startsWith(ACCOUNT_ABI.getFunction("getValidatorsPaginated")!.selector)) return ACCOUNT_ABI.encodeFunctionResult("getValidatorsPaginated", [[OTHER_MODULE], SENTINEL]);
      return word(3n);
    });
    const out = await build().controller.accountState(ACCOUNT, req(OWNER), String(CHAIN));
    expect(out.owner.ethWei).toBe("5");
    expect(out.modules.rawValidators).toEqual([OTHER_MODULE]);
    expect(out.entryPointDepositWei).toBe("3");
  });

  it("hides someone else's account as not found", async () => {
    await expect(build({ ownerEoa: "0x00000000000000000000000000000000000000bb" }).controller.accountState(ACCOUNT, req(OWNER), String(CHAIN))).rejects.toBeInstanceOf(NotFoundException);
    await expect(build(null).controller.accountState(ACCOUNT, req(OWNER), String(CHAIN))).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("nonce", () => {
  it("reads the EntryPoint nonce fresh each time and rejects keys that do not fit in 192 bits", async () => {
    jsonRpcCall.mockResolvedValue(word(42n));
    const { controller } = build();
    expect(await controller.nonce(ACCOUNT, req(OWNER), String(CHAIN), "0")).toEqual({ nonce: "42" });
    await controller.nonce(ACCOUNT, req(OWNER), String(CHAIN), "0");
    expect(jsonRpcCall).toHaveBeenCalledTimes(2);
    await expect(Promise.resolve().then(() => controller.nonce(ACCOUNT, req(OWNER), String(CHAIN), (1n << 192n).toString()))).rejects.toBeInstanceOf(BadRequestException);
    await expect(Promise.resolve().then(() => controller.nonce(ACCOUNT, req(OWNER), String(CHAIN), "not a number"))).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("fees", () => {
  it("returns raw fee data (max fee = 2 x base fee + priority) and is shared inside the ttl", async () => {
    jsonRpcCall.mockImplementation(async (_u: string, method: string) => {
      if (method === "eth_gasPrice") return "0x64"; // 100
      if (method === "eth_maxPriorityFeePerGas") return "0xa"; // 10
      return { baseFeePerGas: "0x32" }; // 50
    });
    const { controller } = build();
    expect(await controller.fees(req(OWNER), String(CHAIN))).toEqual({ gasPrice: "100", maxPriorityFeePerGas: "10", maxFeePerGas: "110" });
    await controller.fees(req(OWNER), String(CHAIN));
    expect(jsonRpcCall).toHaveBeenCalledTimes(3);
  });
});

describe("predict", () => {
  it("only answers for the signed-in wallet and remembers the result", async () => {
    const { controller } = build();
    expect(() => controller.predict(req(OWNER), "0x00000000000000000000000000000000000000bb", String(CHAIN))).toThrow(ForbiddenException);
    jsonRpcCall.mockResolvedValue(`0x${"0".repeat(24)}${ACCOUNT.slice(2).toLowerCase()}`);
    expect(await controller.predict(req(OWNER), OWNER, String(CHAIN))).toEqual({ address: ACCOUNT });
    await controller.predict(req(OWNER), OWNER, String(CHAIN));
    expect(jsonRpcCall).toHaveBeenCalledTimes(1);
  });
});

describe("quote", () => {
  it("returns null output when the chain has no quoter configured, and validates input", async () => {
    const { controller } = build();
    expect(await controller.quote(req(OWNER), "1000", "3000", String(CHAIN))).toEqual({ amountOut: null });
    expect(() => controller.quote(req(OWNER), "abc", "3000", String(CHAIN))).toThrow(BadRequestException);
    expect(() => controller.quote(req(OWNER), "0", "3000", String(CHAIN))).toThrow(BadRequestException);
  });
});

describe("module reads", () => {
  const RECOVERY = "0x00000000000000000000000000000000000000e1";
  const iface = new Interface(["function recoveryConfigs(address) view returns (uint48,uint16,uint16)", "function transfer(address,uint256)"]);
  const OLD = process.env.SOCIAL_RECOVERY_VALIDATOR;
  afterAll(() => { process.env.SOCIAL_RECOVERY_VALIDATOR = OLD; });

  it("refuses contracts and functions that are not on the allow-list", async () => {
    const { controller } = build();
    // SHARED_CONTRACT_SEED is read at import time, so patch the seed object itself
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("../src/config/static-config").SHARED_CONTRACT_SEED.SOCIAL_RECOVERY_VALIDATOR = RECOVERY;
    const ok = iface.encodeFunctionData("recoveryConfigs", [ACCOUNT]);
    jsonRpcCall.mockResolvedValue(word(1n));
    expect(await controller.moduleRead(req(OWNER), { chainId: CHAIN, to: RECOVERY, data: ok })).toEqual({ data: word(1n) });
    expect(() => controller.moduleRead(req(OWNER), { chainId: CHAIN, to: USDC, data: ok })).toThrow(BadRequestException);
    expect(() => controller.moduleRead(req(OWNER), { chainId: CHAIN, to: RECOVERY, data: iface.encodeFunctionData("transfer", [ACCOUNT, 1n]) })).toThrow(BadRequestException);
  });
});

describe("owner state", () => {
  it("returns the signed-in wallet's own balances in one batched call", async () => {
    aggregate3.mockResolvedValue({ block: 9, results: [{ success: true, returnData: word(11n) }, { success: true, returnData: word(22n) }] });
    const { controller } = build();
    expect(await controller.owner(req(OWNER), String(CHAIN))).toMatchObject({ address: OWNER, ethWei: "11", usdcWei: "22", isMultisigOwner: false, asOfBlock: 9 });
    expect(aggregate3).toHaveBeenCalledTimes(1);
  });
});

describe("cache invalidation by events", () => {
  it("drops an account's cached state when the bus reports a change for it", async () => {
    let listener: ((event: Record<string, unknown>) => void) | undefined;
    const bus = { subscribe: (fn: typeof listener) => { listener = fn; return () => undefined; } };
    const repo = {
      findChainWithContracts: jest.fn(async () => ({ isActive: true, rpcUrl: "http://rpc", contracts: [] })),
      findSmartAccount: jest.fn(async () => ({ ownerEoa: OWNER }))
    };
    const service = new ChainReadsService(repo as never, bus as never);
    service.onModuleInit();
    const results = (deposit: bigint) => ({ block: 1, results: [{ success: true, returnData: word(deposit) }, { success: true, returnData: "0x" }, { success: true, returnData: word(0n) }] });
    aggregate3.mockResolvedValueOnce(results(1n)).mockResolvedValueOnce(results(2n));
    expect((await service.accountState(ACCOUNT, CHAIN, OWNER)).entryPointDepositWei).toBe("1");
    expect((await service.accountState(ACCOUNT, CHAIN, OWNER)).entryPointDepositWei).toBe("1"); // cached
    listener!({ type: "balance.changed", chainId: CHAIN, account: ACCOUNT.toLowerCase(), owner: OWNER.toLowerCase() });
    expect((await service.accountState(ACCOUNT, CHAIN, OWNER)).entryPointDepositWei).toBe("2");
  });
});

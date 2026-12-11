import { AbiCoder, Interface } from "ethers";
import { ChainReaderService, readLedgerBatch } from "../src/common/chain-reader";
import { MULTICALL3_ADDRESS, resetMulticallSupportCache } from "../src/common/multicall";
import { jsonRpcCall } from "../src/common/json-rpc";
import type { ResourceTag } from "../src/common/action-tags";

jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: jest.fn() }));
const rpc = jest.mocked(jsonRpcCall);
const coder = AbiCoder.defaultAbiCoder();

const SA = "0x00000000000000000000000000000000000000a1";
const USDC = "0x00000000000000000000000000000000000000c1";
const POOL = "0x00000000000000000000000000000000000000d1";
const FEED = "0x00000000000000000000000000000000000000f1";
const PM = "0x00000000000000000000000000000000000000e1";
const VALIDATOR = "0x00000000008bDABA73cD9815d79069c247Eb4bDA";
const CONTRACTS = { usdcToken: USDC, paymaster: PM, aavePool: POOL, priceFeed: FEED };
const ALL: ReadonlySet<ResourceTag> = new Set(["DEPLOYMENT", "SESSION_KEY", "APPROVAL", "AAVE_POSITION", "USDC_BALANCE", "ETH_BALANCE", "MARKET_PRICES"]);

const MC = new Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
  "function getBlockNumber() view returns (uint256)", "function getEthBalance(address) view returns (uint256)"
]);
const sel = (sig: string) => new Interface([`function ${sig}`]).getFunction(sig.split("(")[0])!.selector;
const word = (n: bigint) => coder.encode(["uint256"], [n]);

interface World { multicall: boolean; deployed: boolean; block: bigint; priceAgeSeconds: number; failAllowance: boolean }
let world: World;

/** What the chain answers for one inner call: [success, returnData]. */
function answer(target: string, data: string): [boolean, string] {
  const s = data.slice(0, 10);
  const t = target.toLowerCase();
  if (t === MULTICALL3_ADDRESS.toLowerCase() && s === sel("getBlockNumber()")) return [true, word(world.block)];
  if (t === MULTICALL3_ADDRESS.toLowerCase() && s === sel("getEthBalance(address)")) return [true, word(16n)];
  if (t === USDC && s === sel("balanceOf(address)")) return [true, word(data.toLowerCase().includes(POOL.slice(2)) ? 9_000_000n : 5_000_000n)];
  if (t === USDC && s === sel("allowance(address,address)")) return world.failAllowance ? [false, "0x"] : [true, word(7n)];
  if (t === POOL && s === sel("earned(address)")) return [true, word(3n)];
  if (t === POOL && s === sel("positions(address)")) return [true, coder.encode(["uint256", "uint256", "uint256"], [100n, 0n, 0n])];
  if (t === POOL && s === sel("apy()")) return [true, word(482n)];
  if (t === FEED && s === sel("decimals()")) return [true, coder.encode(["uint8"], [8])];
  if (t === FEED && s === sel("latestRoundData()")) {
    const at = Math.floor(Date.now() / 1000) - world.priceAgeSeconds;
    return [true, coder.encode(["uint80", "int256", "uint256", "uint256", "uint80"], [5n, 300_000_000_000n, at, at, 5n])];
  }
  if (t === SA && s === sel("getValidatorsPaginated(address,uint256)")) {
    // A call to an address with no code succeeds with empty data.
    return world.deployed ? [true, coder.encode(["address[]", "address"], [[VALIDATOR], SA])] : [true, "0x"];
  }
  return [false, "0x"];
}

beforeEach(() => {
  world = { multicall: true, deployed: true, block: 100n, priceAgeSeconds: 0, failAllowance: false };
  resetMulticallSupportCache();
  rpc.mockReset();
  rpc.mockImplementation(async (_url: string, method: string, params: unknown[]) => {
    if (method === "eth_blockNumber") return `0x${world.block.toString(16)}`;
    if (method === "eth_getBalance") return "0x10";
    if (method === "eth_getCode") return world.deployed ? "0x6001" : "0x";
    if (method === "eth_call") {
      const { to, data } = params[0] as { to: string; data: string };
      if (to.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase() && data.startsWith(sel("aggregate3((address,bool,bytes)[])"))) {
        if (!world.multicall) return "0x";
        const [calls] = MC.decodeFunctionData("aggregate3", data);
        return MC.encodeFunctionResult("aggregate3", [(calls as Array<{ target: string; callData: string }>).map((c) => answer(c.target, c.callData))]);
      }
      const [ok, out] = answer(to, data);
      return ok ? out : null;
    }
    return null;
  });
});

const ethCalls = () => rpc.mock.calls.filter(([, method]) => method === "eth_call").length;

describe("batched ledger read (one eth_call per sync)", () => {
  it("reads a whole account, its market data and the block in ONE RPC call", async () => {
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, ALL);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(read?.block).toBe(100);
    expect(read?.ledger).toEqual(expect.objectContaining({
      ethBalanceWei: "16", usdcBalanceWei: "5000000", paymasterAllowanceWei: "7",
      aaveDepositedWei: "100", aaveEarningsWei: "3", isDeployed: true, hasSessionKeyModule: true
    }));
    expect(read?.ledger.ledgerUpdatedAt).toBeInstanceOf(Date);
    expect(read?.market).toEqual(expect.objectContaining({ ethPriceUsd: "3000.000000", usdcPriceUsd: "1.000000", aaveApyBps: 482, aaveLiquidity: "9.0" }));
  });

  it("an undeployed account needs one extra read to be told apart from 'does not answer'", async () => {
    world.deployed = false;
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, new Set<ResourceTag>(["DEPLOYMENT", "SESSION_KEY", "ETH_BALANCE"]));
    expect(read?.ledger).toEqual(expect.objectContaining({ isDeployed: false, hasSessionKeyModule: false, ethBalanceWei: "16" }));
    expect(ethCalls()).toBe(1);
    expect(rpc.mock.calls.filter(([, m]) => m === "eth_getCode")).toHaveLength(1);
  });

  it("a session-key-only read of an undeployed account needs no extra call and does not claim anything about deployment", async () => {
    world.deployed = false;
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, new Set<ResourceTag>(["SESSION_KEY"]));
    expect(read?.ledger.hasSessionKeyModule).toBe(false);
    expect(read?.ledger.isDeployed).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("reads only what was asked for", async () => {
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, new Set<ResourceTag>(["ETH_BALANCE"]));
    expect(Object.keys(read!.ledger).sort()).toEqual(["ethBalanceWei", "ledgerUpdatedAt"]);
    expect(read?.market).toEqual({});
  });

  it("makes no RPC call when none of the requested contracts is configured", async () => {
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, {}, new Set<ResourceTag>(["USDC_BALANCE", "APPROVAL", "AAVE_POSITION"]));
    expect(read).toEqual({ ledger: {}, market: {} });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("one failing read does not lose the others", async () => {
    world.failAllowance = true;
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, ALL);
    expect(read?.ledger.paymasterAllowanceWei).toBeUndefined();
    expect(read?.ledger.usdcBalanceWei).toBe("5000000");
  });

  it("does not publish a stale Chainlink price but keeps the rest of the market data", async () => {
    world.priceAgeSeconds = 10 * 60 * 60;
    const read = await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, new Set<ResourceTag>(["MARKET_PRICES"]));
    expect(read?.market.ethPriceUsd).toBeUndefined();
    expect(read?.market.aaveApyBps).toBe(482);
  });

  it("returns undefined on a chain without Multicall3", async () => {
    world.multicall = false;
    expect(await readLedgerBatch("http://rpc", SA, VALIDATOR, CONTRACTS, ALL)).toBeUndefined();
  });
});

describe("ChainReaderService.readResources", () => {
  it("falls back to single reads (and still reports a block) when the chain has no Multicall3", async () => {
    world.multicall = false;
    const read = await new ChainReaderService().readResources("http://rpc", SA, VALIDATOR, CONTRACTS, ALL);
    expect(read.block).toBe(100);
    expect(read.ledger.usdcBalanceWei).toBe("5000000");
    expect(rpc.mock.calls.length).toBeGreaterThan(5);
  });

  it("gives the same answer with and without Multicall3", async () => {
    const strip = (r: { ledger: object; market: object }) => {
      const { ledgerUpdatedAt, ...ledger } = r.ledger as Record<string, unknown>; void ledgerUpdatedAt;
      const { priceUpdatedAt, aaveUpdatedAt, ...market } = r.market as Record<string, unknown>; void priceUpdatedAt; void aaveUpdatedAt;
      return { ledger, market };
    };
    const batched = await new ChainReaderService().readResources("http://rpc", SA, VALIDATOR, CONTRACTS, ALL);
    world.multicall = false; resetMulticallSupportCache();
    const single = await new ChainReaderService().readResources("http://rpc2", SA, VALIDATOR, CONTRACTS, ALL);
    expect(strip(batched)).toEqual(strip(single));
  });
});

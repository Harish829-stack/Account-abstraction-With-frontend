import { AbiCoder, Interface } from "ethers";
import { readFullLedger, readMarketData } from "../src/common/chain-reader";
import { jsonRpcCall } from "../src/common/json-rpc";

jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: jest.fn() }));
const rpc = jest.mocked(jsonRpcCall);
const coder = AbiCoder.defaultAbiCoder();
const SA = "0x00000000000000000000000000000000000000a1";
const USDC = "0x00000000000000000000000000000000000000c1";
const POOL = "0x00000000000000000000000000000000000000d1";
const FEED = "0x00000000000000000000000000000000000000f1";
const PM = "0x00000000000000000000000000000000000000e1";
const sel = (sig: string) => new Interface([`function ${sig}`]).getFunction(sig.split("(")[0])!.selector;

function chain(updatedAtOffset = 0) {
  rpc.mockImplementation(async (_url: string, method: string, params: unknown[]) => {
    if (method === "eth_getBalance") return "0x10";
    if (method === "eth_getCode") return "0x6001";
    const { to, data } = params[0] as { to: string; data: string };
    const s = data.slice(0, 10);
    if (to === USDC && s === sel("balanceOf(address)")) return coder.encode(["uint256"], [data.includes(POOL.slice(2)) ? 9_000_000n : 5_000_000n]);
    if (to === USDC && s === sel("allowance(address,address)")) return coder.encode(["uint256"], [7n]);
    if (to === POOL && s === sel("earned(address)")) return coder.encode(["uint256"], [3n]);
    if (to === POOL && s === sel("positions(address)")) return coder.encode(["uint256", "uint256", "uint256"], [100n, 0n, 0n]);
    if (to === POOL && s === sel("apy()")) return coder.encode(["uint256"], [482n]);
    if (to === FEED && s === sel("decimals()")) return coder.encode(["uint8"], [8]);
    if (to === FEED && s === sel("latestRoundData()")) {
      const now = Math.floor(Date.now() / 1000) - updatedAtOffset;
      return coder.encode(["uint80", "int256", "uint256", "uint256", "uint80"], [5n, 300_000_000_000n, now, now, 5n]);
    }
    if (to === SA) return "0x";
    return null;
  });
}

describe("chain reader (through the RPC gateway)", () => {
  beforeEach(() => rpc.mockReset());

  it("reads the whole ledger with plain JSON-RPC calls (no per-read providers)", async () => {
    chain();
    const { ledger, market } = await readFullLedger("http://rpc", SA, "0x0000000000000000000000000000000000000001", { usdcToken: USDC, paymaster: PM, aavePool: POOL, priceFeed: FEED });
    expect(ledger).toEqual(expect.objectContaining({ ethBalanceWei: "16", isDeployed: true, usdcBalanceWei: "5000000", paymasterAllowanceWei: "7", aaveDepositedWei: "100", aaveEarningsWei: "3", hasSessionKeyModule: false }));
    expect(market).toEqual(expect.objectContaining({ ethPriceUsd: "3000.000000", aaveApyBps: 482, aaveLiquidity: "9.0" }));
    expect(rpc.mock.calls.every(([url]) => url === "http://rpc")).toBe(true);
  });

  it("does not publish a stale Chainlink price as current", async () => {
    chain(10 * 60 * 60);
    const market = await readMarketData("http://rpc", USDC, FEED, undefined);
    expect(market.ethPriceUsd).toBeUndefined();
  });
});

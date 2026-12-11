import { Interface } from "ethers";
import { aggregate3, decodeUint, MULTICALL3_ADDRESS, resetMulticallSupportCache } from "../src/common/multicall";
import { jsonRpcCall } from "../src/common/json-rpc";

jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: jest.fn() }));
const rpc = jest.mocked(jsonRpcCall);

const MC = new Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
  "function getBlockNumber() view returns (uint256)"
]);
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const reply = (block: bigint, rest: Array<[boolean, string]>) =>
  MC.encodeFunctionResult("aggregate3", [[[true, word(block)], ...rest]]);
const A = "0x00000000000000000000000000000000000000a1";

describe("aggregate3 (one eth_call for many reads)", () => {
  beforeEach(() => { rpc.mockReset(); resetMulticallSupportCache(); });

  it("sends one eth_call with the block-number probe first and returns results in call order", async () => {
    rpc.mockResolvedValue(reply(1234n, [[true, word(7n)], [false, "0x"]]));
    const batch = await aggregate3("http://rpc", [{ target: A, callData: "0x01" }, { target: A, callData: "0x02" }]);

    expect(rpc).toHaveBeenCalledTimes(1);
    const [, method, params] = rpc.mock.calls[0];
    expect(method).toBe("eth_call");
    const sent = MC.decodeFunctionData("aggregate3", (params[0] as { data: string }).data)[0] as Array<{ target: string; allowFailure: boolean; callData: string }>;
    expect(sent).toHaveLength(3);
    expect(sent[0].target).toBe(MULTICALL3_ADDRESS);
    expect(sent[0].callData).toBe(MC.encodeFunctionData("getBlockNumber"));
    expect(sent[0].allowFailure).toBe(false);
    expect(sent[1].allowFailure).toBe(true);
    expect(batch?.block).toBe(1234);
    expect(decodeUint(batch?.results[0])).toBe(7n);
    expect(batch?.results[1]).toEqual({ success: false, returnData: "0x" });
  });

  it("treats a chain without Multicall3 as unsupported and does not probe again until the memory expires", async () => {
    rpc.mockResolvedValue("0x");
    expect(await aggregate3("http://dev", [{ target: A, callData: "0x01" }])).toBeUndefined();
    expect(await aggregate3("http://dev", [{ target: A, callData: "0x01" }])).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
    // another endpoint is unaffected
    rpc.mockResolvedValue(reply(5n, [[true, word(1n)]]));
    expect((await aggregate3("http://other", [{ target: A, callData: "0x01" }]))?.block).toBe(5);
  });

  it("does not remember a failed RPC call as 'unsupported'", async () => {
    rpc.mockRejectedValueOnce(new Error("timeout"));
    expect(await aggregate3("http://flaky", [{ target: A, callData: "0x01" }])).toBeUndefined();
    rpc.mockResolvedValueOnce(reply(9n, [[true, word(2n)]]));
    expect((await aggregate3("http://flaky", [{ target: A, callData: "0x01" }]))?.block).toBe(9);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("rejects an unusable response instead of returning wrong numbers", async () => {
    rpc.mockResolvedValue("0xdeadbeef");
    expect(await aggregate3("http://bad", [{ target: A, callData: "0x01" }])).toBeUndefined();
    rpc.mockResolvedValue(reply(1n, [])); // fewer results than calls
    expect(await aggregate3("http://short", [{ target: A, callData: "0x01" }])).toBeUndefined();
  });

  it("decodeUint ignores failed or short results", () => {
    expect(decodeUint({ success: false, returnData: word(1n) })).toBeUndefined();
    expect(decodeUint({ success: true, returnData: "0x" })).toBeUndefined();
    expect(decodeUint({ success: true, returnData: word(42n) })).toBe(42n);
  });
});

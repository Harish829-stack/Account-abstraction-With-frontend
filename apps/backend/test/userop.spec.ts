import * as ss from "@aa/smart-sessions";
import { AbiCoder, concat, getAddress, zeroPadValue } from "ethers";
import { loadProxyConfig } from "../src/aa-proxy/proxy.config";
import { checkBudget, checkOperation } from "../src/aa-proxy/sponsor-policy";
import { executeBatch, executeSingle } from "./helpers/userops";
import { decodeErc7579Execute, maxCostWei, parseUserOperation, userOperationHashV07 } from "../src/aa-proxy/userop";

const EP = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const SENDER = "0x1111111111111111111111111111111111111111";
const TARGET = "0x4444444444444444444444444444444444444444";
const coder = AbiCoder.defaultAbiCoder();

const full = {
  sender: SENDER, nonce: "0x1234",
  factory: "0x2222222222222222222222222222222222222222", factoryData: "0xabcdef",
  callData: "0xe9ae5c530000", callGasLimit: "0x186a0", verificationGasLimit: "0x30d40", preVerificationGas: "0xc350",
  maxFeePerGas: "0xb2d05e00", maxPriorityFeePerGas: "0x3b9aca00",
  paymaster: "0x3333333333333333333333333333333333333333", paymasterVerificationGasLimit: "0x11170", paymasterPostOpGasLimit: "0x9c40", paymasterData: "0xdeadbeef",
  signature: "0x"
};

describe("UserOperation hashing (EntryPoint v0.7)", () => {
  // Reference values computed with viem's getUserOperationHash (entryPointVersion 0.7) for the same inputs.
  it("matches viem for an op with factory and paymaster", () => {
    expect(userOperationHashV07(parseUserOperation(full), EP, 11155111)).toBe("0xb8e697cf50bccbee5b318775a7a541b15835b1f423f0bbf2b72bc903c0df48d4");
  });

  it("matches viem for an op without factory or paymaster", () => {
    const { factory, factoryData, paymaster, paymasterVerificationGasLimit, paymasterPostOpGasLimit, paymasterData, ...plain } = full;
    void [factory, factoryData, paymaster, paymasterVerificationGasLimit, paymasterPostOpGasLimit, paymasterData];
    expect(userOperationHashV07(parseUserOperation(plain), EP, 84532)).toBe("0x404533da9d16b2182302fed6fd0e557c7aca1758d818d1f764f71cc2b5445aae");
  });

  it("the signature does not change the hash, and leading zeros in quantities are normalised", () => {
    const a = userOperationHashV07(parseUserOperation({ ...full, signature: "0x1234" }), EP, 11155111);
    const b = userOperationHashV07(parseUserOperation({ ...full, nonce: "0x00001234" }), EP, 11155111);
    expect(a).toBe(b);
  });
});

describe("parseUserOperation", () => {
  it("rejects unknown fields, v0.6 fields, EIP-7702 auth and malformed values", () => {
    expect(() => parseUserOperation({ ...full, evil: 1 })).toThrow(/Unknown/);
    expect(() => parseUserOperation({ ...full, initCode: "0x" })).toThrow(/v0.6/);
    expect(() => parseUserOperation({ ...full, eip7702Auth: { address: SENDER } })).toThrow(/7702/);
    expect(() => parseUserOperation({ ...full, sender: "0x12" })).toThrow(/sender/);
    expect(() => parseUserOperation({ ...full, nonce: "12" })).toThrow(/nonce/);
    expect(() => parseUserOperation({ ...full, callData: "0xabc" })).toThrow(/callData/);
    expect(() => parseUserOperation({ ...full, nonce: `0x${"f".repeat(65)}` })).toThrow(/nonce/);
    expect(() => parseUserOperation({ ...full, callData: `0x${"00".repeat(70_000)}` })).toThrow(/too large/);
    expect(() => parseUserOperation(null)).toThrow();
    expect(() => parseUserOperation([full])).toThrow();
  });

  it("requires gas and signature only when asked", () => {
    const minimal = { sender: SENDER, nonce: "0x0", callData: "0x" };
    expect(parseUserOperation(minimal).callGasLimit).toBe("0x0");
    expect(() => parseUserOperation(minimal, { requireGas: true })).toThrow(/callGasLimit/);
    expect(() => parseUserOperation({ ...full, signature: undefined }, { requireSignature: true })).toThrow(/signature/);
  });

  it("drops dangling paymasterData/factoryData instead of silently accepting them", () => {
    expect(() => parseUserOperation({ sender: SENDER, nonce: "0x0", callData: "0x", paymasterData: "0x12" })).toThrow(/without paymaster/);
    expect(() => parseUserOperation({ sender: SENDER, nonce: "0x0", callData: "0x", factoryData: "0x12" })).toThrow(/without factory/);
  });

  it("computes the v0.7 worst-case cost", () => {
    const op = parseUserOperation(full);
    expect(maxCostWei(op)).toBe((100_000n + 200_000n + 50_000n + 70_000n + 40_000n) * 3_000_000_000n);
  });
});

describe("decodeErc7579Execute", () => {
  it("decodes single and batch executions", () => {
    expect(decodeErc7579Execute(executeSingle(TARGET, 5n, "0xa9059cbb0000"))).toEqual([{ target: getAddress(TARGET), value: 5n, selector: "0xa9059cbb" }]);
    const batch = decodeErc7579Execute(executeBatch([[TARGET, 0n, "0x095ea7b3"], [SENDER, 1n, "0x"]]));
    expect(batch).toEqual([
      { target: getAddress(TARGET), value: 0n, selector: "0x095ea7b3" },
      { target: getAddress(SENDER), value: 1n, selector: null }
    ]);
  });

  it("returns null for anything it cannot read (delegatecall, other selectors, garbage)", () => {
    const mode = `0xff${"00".repeat(31)}`;
    expect(decodeErc7579Execute(concat(["0xe9ae5c53", coder.encode(["bytes32", "bytes"], [mode, "0x"])]))).toBeNull();
    expect(decodeErc7579Execute("0x12345678")).toBeNull();
    expect(decodeErc7579Execute("0xe9ae5c53dead")).toBeNull();
    const delegatecall = concat(["0xe9ae5c53", coder.encode(["bytes32", "bytes"], [`0xff${"00".repeat(31)}`, concat([TARGET, zeroPadValue("0x00", 32)])])]);
    expect(decodeErc7579Execute(delegatecall)).toBeNull();
  });
});

describe("sponsor policy", () => {
  const policy = () => loadProxyConfig({ SPONSOR_ALLOWED_TARGETS: TARGET, SPONSOR_MAX_COST_WEI_PER_OP: "1000000000000000" }).chain(11155111).policy;
  const base = { sender: SENDER, nonce: "0x0", callData: executeSingle(TARGET, 0n, "0x"), signature: "0x" };
  const gas = { callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1" };

  it("allows calls to approved targets and refuses others", () => {
    expect(checkOperation(parseUserOperation(base), policy(), "stub").ok).toBe(true);
    const other = checkOperation(parseUserOperation({ ...base, callData: executeSingle(SENDER, 0n, "0x") }), policy(), "stub");
    expect(other).toEqual({ ok: false, reason: expect.stringMatching(/not sponsored/) });
    expect(checkOperation(parseUserOperation({ ...base, callData: "0x12345678" }), policy(), "stub").ok).toBe(false);
  });

  it("refuses native value transfers and foreign factories", () => {
    expect(checkOperation(parseUserOperation({ ...base, callData: executeSingle(TARGET, 1n, "0x") }), policy(), "stub").ok).toBe(false);
    expect(checkOperation(parseUserOperation({ ...base, factory: TARGET, factoryData: "0x" }), policy(), "stub").ok).toBe(false);
    expect(checkOperation(parseUserOperation({ ...base, factory: ss.NEXUS.FACTORY, factoryData: "0x" }), policy(), "stub").ok).toBe(true);
  });

  it("needs real gas numbers at the final step and enforces the per-op cap", () => {
    expect(checkOperation(parseUserOperation(base), policy(), "final").ok).toBe(false);
    expect(checkOperation(parseUserOperation({ ...base, ...gas }), policy(), "final")).toEqual({ ok: true, maxCostWei: 3n });
    const pricey = { ...gas, maxFeePerGas: "0x38d7ea4c68000" }; // 1e15 per gas
    expect(checkOperation(parseUserOperation({ ...base, ...pricey }), policy(), "final").ok).toBe(false);
  });

  it("budgets: per-account count, per-account wei, per-chain wei", () => {
    const p = { ...policy(), maxOpsPerAccountPerDay: 2, maxWeiPerAccountPerDay: 100n, maxWeiPerChainPerDay: 1_000n };
    expect(checkBudget({ accountOps: 1, accountWei: 10n, chainWei: 10n }, 10n, p).ok).toBe(true);
    expect(checkBudget({ accountOps: 2, accountWei: 10n, chainWei: 10n }, 10n, p).ok).toBe(false);
    expect(checkBudget({ accountOps: 0, accountWei: 95n, chainWei: 10n }, 10n, p).ok).toBe(false);
    expect(checkBudget({ accountOps: 0, accountWei: 0n, chainWei: 995n }, 10n, p).ok).toBe(false);
  });
});

import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { Interface, toBeHex } from "ethers";
import * as ss from "@aa/smart-sessions";
import { AgentSigningService, assertAgentGas } from "../src/agents/agent-signing.service";
import { AgentKeysService } from "../src/agents/agent-keys.service";
import { AgentsRepository } from "../src/agents/agents.repository";
import { AuthRepository } from "../src/auth/auth.repository";
import { jsonRpcCall } from "../src/common/json-rpc";
import { memoryControls } from "./helpers/memory-controls";

jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: jest.fn() }));
const rpc = jest.mocked(jsonRpcCall);
const ACCOUNT = "0x00000000000000000000000000000000000000A1";
const RECIPIENT = "0x000000000000000000000000000000000000A11C";
const OLD_VALIDATOR = "0x9B7Fd296B6b332b525Bd6AD65f621D25C0060323";
const abi = new Interface(["function execute(bytes32,bytes)"]);

describe("backend-only agent signing (Nexus 1.3.3, SmartSessions only)", () => {
  const originalKey = process.env.AGENT_KEY_ENCRYPTION_KEY;
  let service: AgentSigningService;
  let agent: any;
  let op: Record<string, unknown>;
  beforeEach(() => {
    process.env.AGENT_KEY_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    const keys = new AgentKeysService();
    const generated = keys.generate(ACCOUNT, 421614);
    const compiled = ss.compileScopeSession({
      scope: "native", account: ACCOUNT, agent: generated.agentAddress, salt: ss.randomSalt(), maxAmount: "1",
      validUntil: Math.floor(Date.now() / 1000) + 3600, recipients: [RECIPIENT]
    });
    agent = { keyAddress: generated.agentAddress, privateKey: generated.encryptedKey,
      scope: "native", maxAmount: "1", status: "active", revoked: false, validAfter: 0, validUntil: 0,
      rawPermissions: { validatorType: "smart-sessions", permissionId: compiled.permissionId, session: compiled.session, summary: compiled.summary } };
    const findSharedContract = jest.fn();
    service = new AgentSigningService({
      findSmartAccount: jest.fn().mockResolvedValue({ id: 1 }),
      findAgent: jest.fn(async () => agent)
    } as unknown as AgentsRepository, {
      findChain: jest.fn().mockResolvedValue({ isActive: true, viewOnly: false, rpcUrl: "http://test-rpc", contracts: [] }),
      findSharedContract
    } as unknown as AuthRepository, keys, memoryControls());
    op = {
      sender: ACCOUNT, nonce: toBeHex(ss.smartSessionsNonceKey() << 64n), initCode: "0x",
      callData: abi.encodeFunctionData("execute", [`0x${"00".repeat(32)}`, `${RECIPIENT}${"1".padStart(64, "0")}`]),
      accountGasLimits: `0x${"00".repeat(32)}`, gasFees: `0x${"00".repeat(32)}`,
      preVerificationGas: "0x0", paymasterAndData: "0x", signature: "0x"
    };
    rpc.mockReset();
  });
  afterEach(() => {
    if (originalKey === undefined) delete process.env.AGENT_KEY_ENCRYPTION_KEY;
    else process.env.AGENT_KEY_ENCRYPTION_KEY = originalKey;
  });

  it("never signs for a retired SessionKeyValidator agent row (no session record), before any chain call", async () => {
    agent.rawPermissions = { scope: "native", target: RECIPIENT };
    op.nonce = toBeHex(BigInt(OLD_VALIDATOR) << 64n);
    await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toBeInstanceOf(ForbiddenException);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects the retired validator's nonce key even for a SmartSessions agent", async () => {
    op.nonce = toBeHex(BigInt(OLD_VALIDATOR) << 64n);
    await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toThrow("Invalid agent nonce or gas packing");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects revoked database agents before making chain calls", async () => {
    agent.revoked = true;
    await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toBeInstanceOf(ForbiddenException);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses RPC chain mismatches", async () => {
    rpc.mockResolvedValueOnce("0x1");
    await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("refuses plaintext (unencrypted) agent keys", async () => {
    agent.privateKey = "legacy-plaintext-placeholder";
    rpc.mockResolvedValueOnce("0x66eee");
    const smart = new Interface(["function isPermissionEnabled(bytes32,address) view returns (bool)",
      "function getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)) view returns (bytes32)"]);
    rpc.mockResolvedValueOnce(smart.encodeFunctionResult("isPermissionEnabled", [true]))
      .mockResolvedValueOnce(smart.encodeFunctionResult("getUserOpHash", [`0x${"ab".repeat(32)}`]));
    await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  describe("gas and paymaster bounds", () => {
    const gas = (verification: bigint, call: bigint) => `0x${verification.toString(16).padStart(32, "0")}${call.toString(16).padStart(32, "0")}`;
    it("refuses absurd fees, oversized gas limits and a worst-case cost above the cap, before any chain call", async () => {
      op.accountGasLimits = gas(200_000n, 200_000n);
      op.gasFees = gas(1n, 10_000_000_000_000n); // 10,000 gwei
      await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toThrow(/fee per gas/);
      op.gasFees = gas(1n, 1_000_000_000n);
      op.accountGasLimits = gas(20_000_000n, 1n);
      await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toThrow(/gas limit is too high/);
      op.accountGasLimits = gas(9_000_000n, 9_000_000n);
      op.gasFees = gas(1n, 400_000_000_000n);
      await expect(service.sign(ACCOUNT, agent.keyAddress, 421614, op)).rejects.toThrow(/worst-case gas cost/);
      expect(rpc).not.toHaveBeenCalled();
    });

    it("refuses unknown paymasters, accepts the chain's own paymaster", () => {
      const pm = "0x00000000000000000000000000000000000000Fe";
      const pmData = `${pm}${"0".repeat(31)}1${"0".repeat(31)}1`;
      expect(() => assertAgentGas({ ...op, paymasterAndData: pmData }, 421614)).toThrow(/approved paymaster/);
      expect(() => assertAgentGas({ ...op, paymasterAndData: pmData }, 421614, pm)).not.toThrow();
      expect(() => assertAgentGas({ ...op, paymasterAndData: "0x1234" }, 421614, pm)).toThrow(/Invalid paymasterAndData/);
    });
  });
});

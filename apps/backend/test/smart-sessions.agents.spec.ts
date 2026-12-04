import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { Interface, getAddress, recoverAddress, toBeHex } from "ethers";
import * as ss from "@aa/smart-sessions";
import { AgentKeysService } from "../src/agents/agent-keys.service";
import { AgentSigningService } from "../src/agents/agent-signing.service";
import { AgentsRepository } from "../src/agents/agents.repository";
import { AgentsService } from "../src/agents/agents.service";
import { AuthRepository } from "../src/auth/auth.repository";
import { jsonRpcCall } from "../src/common/json-rpc";
import { assertCanonicalContracts, isPermissionEnabled } from "../src/agents/smart-sessions";
import { memoryControls } from "./helpers/memory-controls";

jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: jest.fn() }));
jest.mock("../src/agents/smart-sessions", () => ({
  ...jest.requireActual("../src/agents/smart-sessions"),
  assertCanonicalContracts: jest.fn(),
  isPermissionEnabled: jest.fn()
}));
const rpc = jest.mocked(jsonRpcCall);
const canonical = jest.mocked(assertCanonicalContracts);
const enabled = jest.mocked(isPermissionEnabled);

const CHAIN = 421614;
const ACCOUNT = "0x00000000000000000000000000000000000000A1";
const ALICE = "0x000000000000000000000000000000000000A11C";
const HASH = `0x${"ab".repeat(32)}`;
const EP = new Interface([
  "function getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)) view returns (bytes32)",
  "function execute(bytes32,bytes)"
]);
const single = (to: string, value: bigint, data = "0x") =>
  EP.encodeFunctionData("execute", [`0x${"00".repeat(32)}`, `${to}${value.toString(16).padStart(64, "0")}${data.slice(2)}`]);

describe("Smart Sessions agents", () => {
  const originalKey = process.env.AGENT_KEY_ENCRYPTION_KEY;
  let rows: Map<string, any>;
  let repo: any;
  let keys: AgentKeysService;
  let service: AgentsService;
  let signing: AgentSigningService;
  const chain = { chainId: CHAIN, rpcUrl: "http://rpc", isActive: true, viewOnly: false, contracts: [] as { key: string; address: string }[] };
  const create = (over: Record<string, unknown> = {}) => service.createAgent({
    smartAccountAddress: ACCOUNT, chainId: CHAIN, scope: "native", maxAmount: "0.01", budget: "0.05",
    validUntil: Math.floor(Date.now() / 1000) + 3600, recipients: [ALICE], ...over
  } as any);

  beforeEach(() => {
    process.env.AGENT_KEY_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    rows = new Map();
    repo = {
      findChain: jest.fn(async () => chain),
      recordPendingSpend: jest.fn(async () => undefined),
      findChainWithContracts: jest.fn(async () => chain),
      findSmartAccount: jest.fn(async () => ({ id: 1 })),
      upsertAgent: jest.fn(async (input: any, _id: number, raw: any) => {
        const row = { id: 42, keyAddress: input.agentAddress, name: input.name, groupId: input.groupId, privateKey: input.privateKey, scope: input.scope, maxAmount: input.maxAmount,
          maxValueWei: input.maxValueWei, target: input.target, selector: "0x00000000", status: "pending", revoked: false,
          validAfter: input.validAfter, validUntil: input.validUntil, rawPermissions: raw, createdAt: new Date(), updatedAt: new Date() };
        rows.set(row.keyAddress, row); return row;
      }),
      listAgents: jest.fn(async () => [...rows.values()]),
      findAgent: jest.fn(async (_id: number, address: string) => rows.get(address)),
      activateSmartSessionAgent: jest.fn(async (_id: number, address: string) => Object.assign(rows.get(address), { status: "active" })),
      authorizeAgent: jest.fn()
    };
    keys = new AgentKeysService();
    service = new AgentsService(repo as AgentsRepository, keys);
    signing = new AgentSigningService(repo as AgentsRepository, {
      findChain: jest.fn(async () => chain),
      findSharedContract: jest.fn(async (key: string) => key === "ENTRY_POINT" ? { address: ss.ADDRESSES.ENTRY_POINT_V07 } : null)
    } as unknown as AuthRepository, keys, memoryControls());
    rpc.mockReset(); canonical.mockReset(); enabled.mockReset();
  });
  afterEach(() => {
    if (originalKey === undefined) delete process.env.AGENT_KEY_ENCRYPTION_KEY;
    else process.env.AGENT_KEY_ENCRYPTION_KEY = originalKey;
  });


  describe("agent names", () => {
    it("stores the owner's chosen name, trimmed and single-spaced", async () => {
      const agent = await create({ name: "  Rent   payer " });
      expect(agent.name).toBe("Rent payer");
    });

    it("defaults to a readable, numbered name per scope", async () => {
      expect((await create()).name).toBe("ETH Transfer Assistant");
      expect((await create()).name).toBe("ETH Transfer Assistant 2");
    });

    it("refuses a duplicate name among active agents, case-insensitively", async () => {
      await create({ name: "Savings" });
      await expect(create({ name: "savings" })).rejects.toBeInstanceOf(ConflictException);
    });

    it("lets a revoked agent's name be reused", async () => {
      const first = await create({ name: "Savings" });
      Object.assign(rows.get(first.agentAddress), { revoked: true, status: "revoked" });
      await expect(create({ name: "Savings" })).resolves.toMatchObject({ name: "Savings" });
    });

    it("lets agents created together share one name via groupId, but not with other groups", async () => {
      const a = await create({ name: "All rounder", groupId: "group-aaaa-1111" });
      const b = await create({ name: "All rounder", groupId: "group-aaaa-1111" });
      expect(a.groupId).toBe("group-aaaa-1111");
      expect(b.name).toBe("All rounder");
      await expect(create({ name: "All rounder", groupId: "group-bbbb-2222" })).rejects.toBeInstanceOf(ConflictException);
      await expect(create({ name: "all rounder" })).rejects.toBeInstanceOf(ConflictException);
    });

    it("rejects names that are too short or too long", async () => {
      await expect(create({ name: "a" })).rejects.toBeInstanceOf(BadRequestException);
      await expect(create({ name: "x".repeat(41) })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it("creates a pending agent with an on-chain session the owner must enable", async () => {
    const agent = await create();
    expect(agent.validatorType).toBe("smart-sessions");
    expect(agent.status).toBe("pending");
    expect(agent.enableCall?.to).toBe(ss.ADDRESSES.SMART_SESSIONS);
    // New sessions let the user pay gas through the paymaster (the signer pins which one).
    expect(agent.permitsPaymaster).toBe(true);
    expect(agent.revokeCall?.data).toContain(agent.permissionId!.slice(2));
    const stored = rows.get(agent.agentAddress).rawPermissions;
    expect(ss.getPermissionId(stored.session)).toBe(agent.permissionId);
    expect(stored.session.actions.map((a: any) => a.actionTarget)).toEqual([getAddress(ALICE)]);
    expect(canonical).toHaveBeenCalledTimes(1);
  });

  it("rejects scopes it cannot enforce and chains without the canonical contracts", async () => {
    await expect(create({ recipients: [] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(create({ scope: "custom" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(create({ scope: "erc20" })).rejects.toBeInstanceOf(BadRequestException); // no usdcToken configured
    canonical.mockRejectedValueOnce(new ServiceUnavailableException("missing"));
    await expect(create()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("authorizes only after the permission is enabled on-chain", async () => {
    const agent = await create();
    enabled.mockResolvedValueOnce(false);
    await expect(service.authorizeAgent({ smartAccountAddress: ACCOUNT, chainId: CHAIN, agentAddress: agent.agentAddress,
      target: ALICE, maxValueWei: "999" })).rejects.toBeInstanceOf(ConflictException);
    enabled.mockResolvedValueOnce(true);
    const active = await service.authorizeAgent({ smartAccountAddress: ACCOUNT, chainId: CHAIN, agentAddress: agent.agentAddress });
    expect(active.status).toBe("active");
    expect(repo.authorizeAgent).not.toHaveBeenCalled(); // client-supplied limits are ignored
  });

  describe("signing", () => {
    let agent: any;
    let op: Record<string, unknown>;
    beforeEach(async () => {
      agent = await create();
      rows.get(agent.agentAddress).status = "active";
      op = {
        sender: ACCOUNT, nonce: toBeHex(ss.smartSessionsNonceKey() << 64n), initCode: "0x",
        callData: single(ALICE, 10n ** 15n),
        accountGasLimits: `0x${"00".repeat(32)}`, gasFees: `0x${"00".repeat(32)}`,
        preVerificationGas: "0x0", paymasterAndData: "0x", signature: "0x"
      };
      rpc.mockResolvedValueOnce(toBeHex(CHAIN)).mockResolvedValueOnce(EP.encodeFunctionResult("getUserOpHash", [HASH]));
    });

    it("returns a USE-mode signature: 0x00 || permissionId || raw ECDSA over the userOpHash", async () => {
      enabled.mockResolvedValueOnce(true);
      const { signature } = await signing.sign(ACCOUNT, agent.agentAddress, CHAIN, op);
      expect(signature.slice(0, 4)).toBe("0x00");
      expect(`0x${signature.slice(4, 68)}`).toBe(agent.permissionId);
      expect(recoverAddress(HASH, `0x${signature.slice(68)}`)).toBe(agent.agentAddress);
      // What this signature will spend is remembered, to be settled when the operation is included.
      expect(repo.recordPendingSpend).toHaveBeenCalledWith(42, HASH, 10n ** 15n);
    });

    it("still returns the signature when recording the pending spend fails", async () => {
      enabled.mockResolvedValueOnce(true);
      repo.recordPendingSpend.mockRejectedValueOnce(new Error("db down"));
      await expect(signing.sign(ACCOUNT, agent.agentAddress, CHAIN, op)).resolves.toHaveProperty("signature");
    });

    it("refuses calls outside the session before touching the chain", async () => {
      op.callData = single("0x000000000000000000000000000000000000dEaD", 1n);
      await expect(signing.sign(ACCOUNT, agent.agentAddress, CHAIN, op)).rejects.toBeInstanceOf(ForbiddenException);
      expect(enabled).not.toHaveBeenCalled();
    });

    it("refuses the legacy validator's nonce key", async () => {
      op.nonce = toBeHex(BigInt("0x0000000000000000000000000000000000000003") << 64n);
      await expect(signing.sign(ACCOUNT, agent.agentAddress, CHAIN, op)).rejects.toBeInstanceOf(BadRequestException);
    });

    it("refuses when the session is not enabled on-chain (revoked by the owner)", async () => {
      enabled.mockResolvedValueOnce(false);
      await expect(signing.sign(ACCOUNT, agent.agentAddress, CHAIN, op)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("refuses a tampered stored session", async () => {
      rows.get(agent.agentAddress).rawPermissions.session.salt = `0x${"11".repeat(32)}`;
      enabled.mockResolvedValue(true);
      await expect(signing.sign(ACCOUNT, agent.agentAddress, CHAIN, op)).rejects.toThrow("integrity check");
    });
  });
});

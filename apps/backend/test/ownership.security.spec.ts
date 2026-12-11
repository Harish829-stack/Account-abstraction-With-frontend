import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { Interface } from "ethers";
import { OwnershipService } from "../src/auth/ownership.service";
import { AuthRepository } from "../src/auth/auth.repository";
import type { AuthSession } from "../src/auth/auth.service";
import { jsonRpcCall } from "../src/common/json-rpc";
import * as ss from "@aa/smart-sessions";

jest.mock("../src/common/json-rpc", () => ({ jsonRpcCall: jest.fn() }));
const rpc = jest.mocked(jsonRpcCall);
const OWNER = "0x0000000000000000000000000000000000000001";
const ACCOUNT = "0x0000000000000000000000000000000000000002";
const OTHER = "0x0000000000000000000000000000000000000003";
const session = { sub: OWNER, chainId: 421614 } as AuthSession;
const ownerAbi = new Interface(["function getOwner(address) view returns (address)"]);
const factoryAbi = ss.nexus.factoryIface;

describe("live account ownership", () => {
  let service: OwnershipService;
  beforeEach(() => {
    process.env.OWNERSHIP_CACHE_TTL_MS = "0"; // these tests exercise the live check; caching has its own tests below
    rpc.mockReset();
    service = new OwnershipService({
      findChain: jest.fn().mockResolvedValue({ isActive: true, viewOnly: false, rpcUrl: "http://test-rpc" }),
      findSharedContract: jest.fn().mockResolvedValue({ address: OTHER })
    } as unknown as AuthRepository);
  });

  it("uses live validator ownership instead of trusting a stored owner", async () => {
    rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x1234")
      .mockResolvedValueOnce(ownerAbi.encodeFunctionResult("getOwner", [OWNER]));
    await expect(service.requireOwner(session, ACCOUNT, 421614)).resolves.toBeUndefined();
    rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x1234")
      .mockResolvedValueOnce(ownerAbi.encodeFunctionResult("getOwner", [OTHER]));
    await expect(service.requireOwner(session, ACCOUNT, 421614)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("reads the owner from the canonical K1MeeValidator, never from a database row", async () => {
    rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x1234")
      .mockResolvedValueOnce(ownerAbi.encodeFunctionResult("getOwner", [OWNER]));
    await service.requireOwner(session, ACCOUNT, 421614);
    expect((rpc.mock.calls[2][2][0] as { to: string }).to).toBe(ss.NEXUS.K1_MEE_VALIDATOR);
  });

  it("treats getOwner() == account (no owner set) as not owned", async () => {
    rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x1234")
      .mockResolvedValueOnce(ownerAbi.encodeFunctionResult("getOwner", [ACCOUNT]));
    await expect(service.requireOwner({ ...session, sub: ACCOUNT } as AuthSession, ACCOUNT, 421614)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("binds undeployed ownership to the official Nexus 1.3.3 factory's index 1 prediction", async () => {
    rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x")
      .mockResolvedValueOnce(factoryAbi.encodeFunctionResult("computeAccountAddress", [ACCOUNT]));
    await service.requireOwner(session, ACCOUNT, 421614);
    const call = rpc.mock.calls[2][2][0] as { to: string; data: string };
    expect(call.to).toBe(ss.NEXUS.FACTORY);
    const [initData, salt] = factoryAbi.decodeFunctionData("computeAccountAddress", call.data);
    expect(initData).toBe(ss.nexus.getAccountInitData(OWNER));
    expect(BigInt(salt)).toBe(1n);
  });

  it("rejects fake counterfactual accounts, wrong-chain sessions, and misconfigured RPCs", async () => {
    rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x")
      .mockResolvedValueOnce(factoryAbi.encodeFunctionResult("computeAccountAddress", [OTHER]));
    await expect(service.requireOwner(session, ACCOUNT, 421614)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.requireOwner(session, ACCOUNT, 1)).rejects.toBeInstanceOf(ForbiddenException);
    rpc.mockResolvedValueOnce("0x1");
    await expect(service.requireOwner(session, ACCOUNT, 421614)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe("ownership verification cache", () => {
  const build = () => new OwnershipService({ findChain: jest.fn().mockResolvedValue({ isActive: true, viewOnly: false, rpcUrl: "http://test-rpc" }) } as unknown as AuthRepository);
  const answer = (owner: string) => rpc.mockResolvedValueOnce("0x66eee").mockResolvedValueOnce("0x1234").mockResolvedValueOnce(ownerAbi.encodeFunctionResult("getOwner", [owner]));
  beforeEach(() => { rpc.mockReset(); process.env.OWNERSHIP_CACHE_TTL_MS = "60000"; });
  afterAll(() => { delete process.env.OWNERSHIP_CACHE_TTL_MS; });

  it("reads the chain once, then serves repeat requests from memory", async () => {
    const service = build();
    answer(OWNER);
    await service.requireOwner(session, ACCOUNT, 421614);
    await service.requireOwner(session, ACCOUNT, 421614);
    await service.requireOwner(session, ACCOUNT, 421614);
    expect(rpc).toHaveBeenCalledTimes(3);
  });
  it("never caches a refusal, and never lets one wallet use another's verification", async () => {
    const service = build();
    answer(OTHER);
    await expect(service.requireOwner(session, ACCOUNT, 421614)).rejects.toBeInstanceOf(ForbiddenException);
    answer(OWNER);
    await expect(service.requireOwner(session, ACCOUNT, 421614)).resolves.toBeUndefined();
    answer(OWNER);
    await expect(service.requireOwner({ sub: OTHER, chainId: 421614 } as AuthSession, ACCOUNT, 421614)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

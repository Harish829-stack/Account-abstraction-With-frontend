import { AbiCoder, Interface } from "ethers";
import { computeAgentSpend } from "../src/agents/agent-signing.service";
import { AgentUsageService } from "../src/agents/agent-usage.service";

const RECIPIENT = "0x0000000000000000000000000000000000000002";
const TOKEN = "0x0000000000000000000000000000000000000003";
const POOL = "0x0000000000000000000000000000000000000004";
const contracts = { usdcToken: TOKEN, aavePool: POOL };
const execute = new Interface(["function execute(bytes32,bytes)"]);
const erc20 = new Interface(["function transfer(address,uint256)", "function approve(address,uint256)"]);
const deposit = new Interface(["function deposit(uint256)"]);
const single = (target: string, value: bigint, data = "0x") => execute.encodeFunctionData("execute", [`0x${"00".repeat(32)}`,
  `${target}${value.toString(16).padStart(64, "0")}${data.slice(2)}`]);

describe("computeAgentSpend", () => {
  it("counts ETH sent for native and uniswap scopes", () => {
    expect(computeAgentSpend(single(RECIPIENT, 12345n), "native", contracts)).toBe(12345n);
    expect(computeAgentSpend(single(RECIPIENT, 7n), "uniswap", contracts)).toBe(7n);
  });
  it("counts the USDC moved by a transfer", () => {
    const data = erc20.encodeFunctionData("transfer", [RECIPIENT, 2_500_000n]);
    expect(computeAgentSpend(single(TOKEN, 0n, data), "erc20", contracts)).toBe(2_500_000n);
  });
  it("counts the deposit amount of an Aave supply batch", () => {
    const batch = execute.encodeFunctionData("execute", [`0x01${"00".repeat(31)}`, AbiCoder.defaultAbiCoder().encode(["tuple(address,uint256,bytes)[]"], [[
      [TOKEN, 0n, erc20.encodeFunctionData("approve", [POOL, 9n])], [POOL, 0n, deposit.encodeFunctionData("deposit", [9n])]]])]);
    expect(computeAgentSpend(batch, "erc20", contracts)).toBe(9n);
  });
  it("returns 0 for unreadable calldata instead of throwing", () => {
    expect(computeAgentSpend("0x1234", "native", contracts)).toBe(0n);
  });
});

describe("AgentUsageService", () => {
  const account = { chainId: 11155111, address: "0xabc", ownerEoa: "0xowner" };
  function setup(result: unknown) {
    const repo = { settleSpend: jest.fn().mockResolvedValue(result) };
    const bus = { publish: jest.fn().mockResolvedValue(undefined), consume: jest.fn() };
    return { repo, bus, svc: new AgentUsageService(repo as never, bus as never) };
  }
  it("settles on confirmed and reverted, voids on dropped, and tells the owner", async () => {
    const { repo, bus, svc } = setup(account);
    await svc.handle({ type: "userop.confirmed", userOpHash: "0xH1" } as never);
    await svc.handle({ type: "userop.reverted", userOpHash: "0xH2" } as never);
    await svc.handle({ type: "userop.dropped", userOpHash: "0xH3" } as never);
    expect(repo.settleSpend.mock.calls).toEqual([["0xH1", "settled"], ["0xH2", "settled"], ["0xH3", "void"]]);
    expect(bus.publish).toHaveBeenCalledTimes(3);
    expect(bus.publish.mock.calls[0][0]).toMatchObject({ type: "account.updated", owner: "0xowner", scopes: ["agents", "usage"] });
  });
  it("ignores other events and operations that were not an agent's or already settled", async () => {
    const { repo, bus, svc } = setup(null);
    await svc.handle({ type: "userop.submitted", userOpHash: "0xH" } as never);
    await svc.handle({ type: "userop.confirmed" } as never);
    expect(repo.settleSpend).not.toHaveBeenCalled();
    await svc.handle({ type: "userop.confirmed", userOpHash: "0xH" } as never);
    expect(bus.publish).not.toHaveBeenCalled();
  });
});

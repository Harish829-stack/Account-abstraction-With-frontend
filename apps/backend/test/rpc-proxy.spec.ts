import { BadRequestException, NotFoundException } from "@nestjs/common";
import { PROXY_ALLOWED_METHODS, RpcProxyController } from "../src/common/rpc/rpc-proxy.controller";
import { getRpcGateway } from "../src/common/rpc";

jest.mock("../src/common/rpc", () => {
  const actual = jest.requireActual("../src/common/rpc");
  return { ...actual, getRpcGateway: jest.fn() };
});
const gateway = jest.mocked(getRpcGateway);

function build(chain: unknown) {
  const prisma = { chain: { findUnique: jest.fn(async () => chain) } };
  return new RpcProxyController(prisma as never);
}
const ACTIVE = { isActive: true, rpcUrl: "http://primary" };

describe("internal RPC proxy", () => {
  it("forwards an allowed read through the gateway using the chain's own endpoint", async () => {
    const call = jest.fn(async () => "0x10");
    gateway.mockReturnValue({ call } as never);
    const out = await build(ACTIVE).forward("84532", { jsonrpc: "2.0", id: 7, method: "eth_blockNumber", params: [] });
    expect(out).toEqual({ jsonrpc: "2.0", id: 7, result: "0x10" });
    expect(call).toHaveBeenCalledWith("http://primary", "eth_blockNumber", [], { timeoutMs: 12_000 });
  });
  it("refuses anything that could send a transaction, batches, and unknown chains", async () => {
    gateway.mockReturnValue({ call: jest.fn() } as never);
    await expect(build(ACTIVE).forward("84532", { method: "eth_sendRawTransaction", params: ["0x"] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(ACTIVE).forward("84532", { method: "eth_accounts" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(ACTIVE).forward("84532", [{ method: "eth_blockNumber" }])).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(null).forward("84532", { method: "eth_blockNumber" })).rejects.toBeInstanceOf(NotFoundException);
    await expect(build({ isActive: false, rpcUrl: "x" }).forward("84532", { method: "eth_blockNumber" })).rejects.toBeInstanceOf(NotFoundException);
    expect([...PROXY_ALLOWED_METHODS].some((m) => /send|sign|accounts/i.test(m))).toBe(false);
  });
  it("turns a gateway failure into a JSON-RPC error without leaking the upstream URL", async () => {
    gateway.mockReturnValue({ call: jest.fn(async () => { throw new Error("failed https://eth.example/v2/SECRETKEY123 timeout"); }) } as never);
    const out = await build(ACTIVE).forward("84532", { id: 1, method: "eth_call", params: [] });
    expect(out.error?.code).toBe(-32000);
    expect(JSON.stringify(out)).not.toContain("SECRETKEY123");
  });
  it("passes a revert's code and data through so callers can decode custom errors", async () => {
    const { RpcError } = jest.requireActual("../src/common/rpc/types");
    const revert = new RpcError("execution reverted", "deterministic", "eth_call", { code: 3, data: "0x220266b6" + "00".repeat(32) });
    gateway.mockReturnValue({ call: jest.fn(async () => { throw revert; }) } as never);
    const out = await build(ACTIVE).forward("84532", { id: 2, method: "eth_call", params: [] });
    expect(out.error).toEqual({ code: 3, message: "execution reverted", data: "0x220266b6" + "00".repeat(32) });
  });
});

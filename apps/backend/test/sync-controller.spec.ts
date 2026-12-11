import { HttpException, NotFoundException } from "@nestjs/common";
import { SyncController } from "../src/sync/sync.controller";

const OWNER = "0x00000000000000000000000000000000000000aa";
const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const CHAIN = 84532;

function build(ownerEoa: string | null) {
  const sync = { syncAccountTags: jest.fn(async () => undefined) };
  const repo = { findSmartAccount: jest.fn(async () => (ownerEoa ? { ownerEoa } : null)), getLedger: jest.fn(async () => ({ ethBalanceWei: "1" })) };
  return { controller: new SyncController(sync as never, repo as never), sync };
}
const req = (sub: string) => ({ auth: { sub, chainId: CHAIN } }) as never;
const body = { chainId: CHAIN, actionTag: "FULL_SYNC" };

describe("sync endpoints", () => {
  beforeAll(() => { process.env.ENABLED_CHAIN_IDS = "421614,84532"; });
  it("lets the owner sync", async () => {
    const { controller, sync } = build(OWNER);
    await expect(controller.syncAccount(ACCOUNT, body, req(OWNER))).resolves.toEqual({ queued: true });
    expect(sync.syncAccountTags).toHaveBeenCalledTimes(1);
  });
  it("treats someone else's account as not found and never reads the chain for it", async () => {
    const { controller, sync } = build("0x00000000000000000000000000000000000000bb");
    await expect(controller.syncAccount(ACCOUNT, body, req(OWNER))).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.syncAccountAndWait(ACCOUNT, body, req(OWNER))).rejects.toBeInstanceOf(NotFoundException);
    expect(sync.syncAccountTags).not.toHaveBeenCalled();
  });
  it("rate limits a single account", async () => {
    const { controller } = build(OWNER);
    let limited: unknown;
    for (let i = 0; i < 25; i += 1) {
      try { await controller.syncAccount(ACCOUNT, body, req(OWNER)); } catch (error) { limited = error; break; }
    }
    expect(limited).toBeInstanceOf(HttpException);
    expect((limited as HttpException).getStatus()).toBe(429);
  });
});

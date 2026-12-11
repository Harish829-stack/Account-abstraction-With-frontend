import { NotFoundException } from "@nestjs/common";
import { AccountsController } from "../src/accounts/accounts.controller";

const OWNER = "0x00000000000000000000000000000000000000aa";
const ACCOUNT = "0x00000000000000000000000000000000000000a1";

function build(ownerEoa: string | null) {
  const repo = {
    findSmartAccount: jest.fn(async () => (ownerEoa ? { id: 1, ownerEoa } : null)),
    getLedger: jest.fn(async () => ({ ethBalanceWei: "5" })),
    getChainMarketData: jest.fn(async () => ({ ethPriceUsd: 3000 }))
  };
  return { controller: new AccountsController({} as never, repo as never), repo };
}
const req = (sub: string) => ({ auth: { sub, chainId: 84532 } }) as never;

describe("GET accounts/:address/overview", () => {
  it("serves ledger and market from the DB for the owner", async () => {
    const { controller, repo } = build(OWNER);
    const out = await controller.getOverview(ACCOUNT, req(OWNER.toUpperCase().replace("0X", "0x")));
    expect(out).toMatchObject({ address: ACCOUNT, chainId: 84532, ledger: { ethBalanceWei: "5" }, market: { ethPriceUsd: 3000 } });
    expect(repo.getLedger).toHaveBeenCalledWith(ACCOUNT, 84532);
  });
  it("hides accounts owned by someone else, and unknown ones, as not found", async () => {
    await expect(build("0x00000000000000000000000000000000000000bb").controller.getOverview(ACCOUNT, req(OWNER))).rejects.toBeInstanceOf(NotFoundException);
    await expect(build(null).controller.getOverview(ACCOUNT, req(OWNER))).rejects.toBeInstanceOf(NotFoundException);
  });
});

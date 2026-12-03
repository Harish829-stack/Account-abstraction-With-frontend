import { ForbiddenException } from "@nestjs/common";
import { AccountsController } from "../src/accounts/accounts.controller";
import { AccountsService } from "../src/accounts/accounts.service";
import { onAccountCreated } from "../src/common/account-events";

const OWNER = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const row = (ownerEoa: string) => ({ id: 1, address: ACCOUNT, chainId: 84532, ownerEoa, salt: "0x", deployedAt: new Date(0), isDeployed: false });

function service(existingOwner: string | null) {
  const repo = {
    findChain: jest.fn(async () => ({ chainId: 84532 })),
    findSmartAccount: jest.fn(async () => (existingOwner ? row(existingOwner) : null)),
    upsertSmartAccount: jest.fn(async (input: { ownerEoa: string }) => row(input.ownerEoa))
  };
  return { svc: new AccountsService(repo as never), repo };
}
const input = (ownerEoa: string) => ({ address: ACCOUNT, ownerEoa, chainId: 84532, salt: "0x" });

describe("account ownership", () => {
  it("announces a brand-new account once so it is read immediately", async () => {
    const seen: unknown[] = [];
    const stop = onAccountCreated((a) => seen.push(a));
    const { svc } = service(null);
    await svc.upsertSmartAccount(input(OWNER));
    stop();
    expect(seen).toEqual([{ address: ACCOUNT, chainId: 84532 }]);
  });
  it("does not announce an existing account", async () => {
    const seen: unknown[] = [];
    const stop = onAccountCreated((a) => seen.push(a));
    await service(OWNER).svc.upsertSmartAccount(input(OWNER));
    stop();
    expect(seen).toEqual([]);
  });
  it("refuses to re-register an account under a different owner", async () => {
    const { svc, repo } = service(OWNER);
    await expect(svc.upsertSmartAccount(input(OTHER))).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.upsertSmartAccount).not.toHaveBeenCalled();
  });
  it("the endpoint only accepts the signed-in wallet as owner", async () => {
    const { svc } = service(null);
    const controller = new AccountsController(svc, {} as never);
    await expect(controller.upsertSmartAccount({ address: ACCOUNT, ownerEoa: OTHER, chainId: 84532 }, { auth: { sub: OWNER, chainId: 84532 } } as never)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

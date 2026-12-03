import { AccountsRepository, parseLedgerBlocks } from "../src/accounts/accounts.repository";

type Row = { ledgerBlocks: unknown };
const STORED = { ethBalanceWei: "0", usdcBalanceWei: "0", paymasterAllowanceWei: "0", isDeployed: false, hasSessionKeyModule: false, aaveDepositedWei: "0", aaveEarningsWei: "0" };

function fake(row: Row | null) {
  const update = jest.fn(async (args: { data: Record<string, unknown> }) => {
    if (row) row.ledgerBlocks = args.data.ledgerBlocks;
    return args;
  });
  const tx = {
    $queryRaw: jest.fn(async () => (row ? [row] : [])),
    smartAccount: { update, findUnique: jest.fn(async () => (row ? STORED : null)) }
  };
  const prisma = {
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    smartAccount: { update: jest.fn(async () => undefined), findUnique: jest.fn(async () => STORED) }
  };
  return { repo: new AccountsRepository(prisma as never), update, prisma, tx };
}

const NOW = 1_800_000_000_000;

describe("block-guarded ledger writes", () => {
  it("applies a first write and records the block per field group", async () => {
    const row: Row = { ledgerBlocks: null };
    const { repo, update } = fake(row);
    const result = await repo.updateLedgerGuarded(1, { ethBalanceWei: "5", usdcBalanceWei: "9" }, 100, NOW);
    expect(result).toEqual({ applied: ["eth", "usdc"], skipped: [], changed: ["ethBalanceWei", "usdcBalanceWei"] });
    const data = update.mock.calls[0][0].data;
    expect(data).toMatchObject({ ethBalanceWei: "5", usdcBalanceWei: "9" });
    expect(parseLedgerBlocks(data.ledgerBlocks)).toEqual({ eth: [100, NOW], usdc: [100, NOW] });
  });

  it("never lets a read from an older block overwrite a newer one", async () => {
    const row: Row = { ledgerBlocks: { eth: [100, NOW - 1_000] } };
    const { repo, update } = fake(row);
    const result = await repo.updateLedgerGuarded(1, { ethBalanceWei: "OLD" }, 99, NOW);
    expect(result).toEqual({ applied: [], skipped: ["eth"], changed: [] });
    expect(update).not.toHaveBeenCalled();
  });

  it("guards each field group on its own block", async () => {
    // eth was read at block 100, usdc only at 90: a block-95 read keeps eth and refreshes usdc.
    const row: Row = { ledgerBlocks: { eth: [100, NOW - 1_000], usdc: [90, NOW - 1_000] } };
    const { repo, update } = fake(row);
    const result = await repo.updateLedgerGuarded(1, { ethBalanceWei: "OLD", usdcBalanceWei: "NEW" }, 95, NOW);
    expect(result).toEqual({ applied: ["usdc"], skipped: ["eth"], changed: ["usdcBalanceWei"] });
    const data = update.mock.calls[0][0].data;
    expect(data.usdcBalanceWei).toBe("NEW");
    expect("ethBalanceWei" in data).toBe(false);
    expect(parseLedgerBlocks(data.ledgerBlocks)).toEqual({ eth: [100, NOW - 1_000], usdc: [95, NOW] });
  });

  it("accepts the same block again (idempotent re-read)", async () => {
    const row: Row = { ledgerBlocks: { eth: [100, NOW - 1_000] } };
    const { repo } = fake(row);
    expect((await repo.updateLedgerGuarded(1, { ethBalanceWei: "5" }, 100, NOW)).applied).toEqual(["eth"]);
  });

  it("stops guarding once the recorded block is old (reorg, or a dev chain that restarted at block 0)", async () => {
    const row: Row = { ledgerBlocks: { eth: [5_000_000, NOW - 10 * 60_000] } };
    const { repo } = fake(row);
    expect((await repo.updateLedgerGuarded(1, { ethBalanceWei: "5" }, 3, NOW)).applied).toEqual(["eth"]);
  });

  it("writes without recording a block when the node could not tell", async () => {
    const { repo, prisma } = fake({ ledgerBlocks: { eth: [100, NOW] } });
    const result = await repo.updateLedgerGuarded(1, { ethBalanceWei: "5" }, undefined, NOW);
    expect(result.applied).toEqual(["eth"]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.smartAccount.update).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an account that no longer exists", async () => {
    const { repo, update } = fake(null);
    expect(await repo.updateLedgerGuarded(1, { ethBalanceWei: "5" }, 10, NOW)).toEqual({ applied: [], skipped: [], changed: [] });
    expect(update).not.toHaveBeenCalled();
  });

  it("ignores a damaged ledgerBlocks value instead of failing the sync", () => {
    expect(parseLedgerBlocks("junk")).toEqual({});
    expect(parseLedgerBlocks({ eth: ["x", 1], usdc: [1.5, 2] })).toEqual({});
  });
});

describe("changed-field detection", () => {
  it("reports only values that differ, so an unchanged re-read is not news", async () => {
    const row: Row = { ledgerBlocks: null };
    const { repo } = fake(row);
    const result = await repo.updateLedgerGuarded(1, { ethBalanceWei: "0", usdcBalanceWei: "7" }, 100, NOW);
    expect(result.changed).toEqual(["usdcBalanceWei"]);
  });
});

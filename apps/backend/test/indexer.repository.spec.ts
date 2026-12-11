import { IndexerRepository } from "../src/indexer/indexer.repository";

function build(existing: Record<string, unknown> | null) {
  const prisma = {
    userOperation: {
      findUnique: jest.fn().mockResolvedValue(existing),
      upsert: jest.fn().mockResolvedValue({})
    }
  };
  return { repo: new IndexerRepository(prisma as never), prisma };
}

const input = { hash: "0xh", smartAccountId: 1, chainId: 1, status: "confirmed", txHash: "0xt", confirmedBlock: 10, receipt: { source: "entryPointIndexer" } };

describe("IndexerRepository.upsertIndexedUserOperation", () => {
  it("is a no-op when the stored operation already matches", async () => {
    const { repo, prisma } = build({ status: "confirmed", txHash: "0xt", confirmedBlock: 10, confirmedAt: new Date(1), receipt: { bundler: true } });
    await expect(repo.upsertIndexedUserOperation(input)).resolves.toEqual({ changed: false });
    expect(prisma.userOperation.upsert).not.toHaveBeenCalled();
  });

  it("keeps the first confirmation time and a richer receipt when only a field is filled in", async () => {
    const { repo, prisma } = build({ status: "confirmed", txHash: "0xt", confirmedBlock: null, confirmedAt: new Date(1), receipt: { bundler: true } });
    await repo.upsertIndexedUserOperation(input);
    const update = prisma.userOperation.upsert.mock.calls[0][0].update;
    expect(update.confirmedBlock).toBe(10);
    expect(update).not.toHaveProperty("confirmedAt");
    expect(update).not.toHaveProperty("receipt");
  });

  it("stamps confirmation time and receipt when the transaction changed (reorg) or was never confirmed", async () => {
    const reorg = build({ status: "confirmed", txHash: "0xother", confirmedBlock: 9, confirmedAt: new Date(1), receipt: { x: 1 } });
    await reorg.repo.upsertIndexedUserOperation(input);
    expect(reorg.prisma.userOperation.upsert.mock.calls[0][0].update).toEqual(expect.objectContaining({ confirmedAt: expect.any(Date), receipt: input.receipt }));

    const fresh = build({ status: "pending", txHash: null, confirmedBlock: null, confirmedAt: null, receipt: null });
    await fresh.repo.upsertIndexedUserOperation(input);
    expect(fresh.prisma.userOperation.upsert.mock.calls[0][0].update).toEqual(expect.objectContaining({ confirmedAt: expect.any(Date), receipt: input.receipt }));
  });

  it("creates the row when the operation is unknown", async () => {
    const { repo, prisma } = build(null);
    await expect(repo.upsertIndexedUserOperation(input)).resolves.toEqual({ changed: true, statusChanged: true });
    expect(prisma.userOperation.upsert.mock.calls[0][0].create).toEqual(expect.objectContaining({ hash: "0xh", confirmedAt: expect.any(Date) }));
  });
});

import { PrismaClient } from "@prisma/client";
import { AaProxyRepository } from "../../src/aa-proxy/aa-proxy.repository";
import { AccountsRepository } from "../../src/accounts/accounts.repository";
import { loadProxyConfig } from "../../src/aa-proxy/proxy.config";
import { SponsorshipRepository } from "../../src/aa-proxy/sponsorship.repository";
import { IndexerRepository } from "../../src/indexer/indexer.repository";
import type { PrismaService } from "../../src/prisma/prisma.service";
import { ReceiptsRepository } from "../../src/receipts/receipts.repository";
import { UserOpsRepository } from "../../src/user-ops/user-ops.repository";
import { WebhookRepository } from "../../src/webhooks/webhook.repository";

/**
 * Runs the repositories against a real Postgres with every migration applied. Opt-in:
 *   INTEGRATION_DATABASE_URL=postgresql://... npx jest test/integration
 * The database is wiped between tests: never point this at a database you care about.
 */
const URL = process.env.INTEGRATION_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;

describeDb("repositories against Postgres", () => {
  let prisma: PrismaClient;
  const db = () => prisma as unknown as PrismaService;
  const CHAIN = 11155111;
  const SENDER = "0x1111111111111111111111111111111111111111";

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: URL });
  });
  afterAll(async () => prisma.$disconnect());

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`TRUNCATE "PaymasterSponsorship", "WebhookEvent", "UserOperation", "SmartAccount", "ChainContract", "Chain" RESTART IDENTITY CASCADE`);
    await prisma.chain.create({
      data: {
        chainId: CHAIN, name: "Sepolia", rpcUrl: "https://rpc", bundlerUrl: "https://bundler", explorerUrl: "https://x",
        nativeSymbol: "ETH", nativeName: "Ether", isTestnet: true, minPriorityFeeWei: "1", minFeeWei: "1"
      }
    });
  });

  async function account(address = SENDER) {
    return prisma.smartAccount.create({ data: { chainId: CHAIN, address, ownerEoa: "0x00000000000000000000000000000000000000aa", salt: "0x" } });
  }

  describe("SponsorshipRepository", () => {
    const policy = { ...loadProxyConfig({}).chain(CHAIN).policy, maxOpsPerAccountPerDay: 3, maxWeiPerAccountPerDay: 1_000n, maxWeiPerChainPerDay: 2_500n };
    const input = (nonce: string, cost = 100n, sender = SENDER) => ({ chainId: CHAIN, sender, nonce, mode: "sponsor", paymaster: "0x55", maxCostWei: cost, requestedBy: "0xaa" });

    it("enforces the per-account operation count and treats a re-sign of the same nonce as a replacement", async () => {
      const repo = new SponsorshipRepository(db());
      for (const nonce of ["0x1", "0x2", "0x3"]) expect((await repo.reserve(input(nonce), policy)).ok).toBe(true);
      expect((await repo.reserve(input("0x3", 150n), policy)).ok).toBe(true);
      expect(await prisma.paymasterSponsorship.count()).toBe(3);
      expect((await repo.reserve(input("0x4"), policy))).toEqual({ ok: false, reason: expect.stringMatching(/operation limit/) });
    });

    it("concurrent requests cannot overshoot the chain budget (advisory lock)", async () => {
      const repo = new SponsorshipRepository(db());
      const senders = Array.from({ length: 40 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
      const results = await Promise.all(senders.map((sender) => repo.reserve(input("0x1", 100n, sender), policy)));
      expect(results.filter((r) => r.ok)).toHaveLength(25);
      const total = await prisma.paymasterSponsorship.aggregate({ _sum: { maxCostWei: true } });
      expect(total._sum.maxCostWei?.toFixed(0)).toBe("2500");
    });

    it("reservations older than 24h no longer count; release gives the budget back", async () => {
      const repo = new SponsorshipRepository(db());
      const old = new Date(Date.now() - 25 * 60 * 60_000);
      await repo.reserve(input("0x1", 900n), policy, old);
      const fresh = await repo.reserve(input("0x2", 900n), policy);
      expect(fresh.ok).toBe(true);
      expect((await repo.reserve(input("0x3", 200n), policy)).ok).toBe(false);
      await repo.release(fresh.id!);
      expect((await repo.reserve(input("0x3", 200n), policy)).ok).toBe(true);
      await repo.attachHash(fresh.id! + 1, "0xABC");
      expect((await prisma.paymasterSponsorship.findFirst({ where: { nonce: "0x3" } }))?.userOpHash).toBe("0xabc");
      expect(await repo.usageToday(CHAIN)).toEqual({ operations: 1, maxCostWei: "200" });
    });
  });

  describe("UserOperation lifecycle", () => {
    const HASH = `0x${"ab".repeat(32)}`;

    it("proxy records once, matches the account case-insensitively, and a resubmitted dropped op is tracked again", async () => {
      const existing = await account(SENDER.toUpperCase().replace("0X", "0x"));
      const repo = new AaProxyRepository(db());
      const first = await repo.recordSubmitted({ chainId: CHAIN, sender: SENDER, ownerEoa: "0xaa", userOpHash: HASH, callData: "0x" });
      expect(first).toEqual({ account: expect.objectContaining({ id: existing.id }), created: true });
      expect((await repo.recordSubmitted({ chainId: CHAIN, sender: SENDER, ownerEoa: "0xaa", userOpHash: HASH, callData: "0x" })).created).toBe(false);
      expect(await prisma.smartAccount.count()).toBe(1);

      await prisma.userOperation.update({ where: { hash: HASH }, data: { status: "dropped", droppedReason: "x", trackAttempts: 5 } });
      expect((await repo.recordSubmitted({ chainId: CHAIN, sender: SENDER, ownerEoa: "0xaa", userOpHash: HASH, callData: "0x" })).created).toBe(true);
      expect(await prisma.userOperation.findUnique({ where: { hash: HASH } })).toEqual(expect.objectContaining({ status: "pending", droppedReason: null, trackAttempts: 0, submittedVia: "proxy" }));
    });

    it("tracker: lease is exclusive, settle/drop never overwrite a settled op, dropped can still be confirmed", async () => {
      const acct = await account();
      await prisma.userOperation.create({ data: { hash: HASH, smartAccountId: acct.id, chainId: CHAIN, status: "pending" } });
      const repo = new ReceiptsRepository(db());
      const now = new Date();
      expect(await repo.listDue(10, now)).toHaveLength(1);
      const leases = await Promise.all([repo.lease(HASH, 60_000, now), repo.lease(HASH, 60_000, now)]);
      expect(leases.filter(Boolean)).toHaveLength(1);
      expect(await repo.listDue(10, now)).toHaveLength(0);

      expect(await repo.drop(HASH, "gone")).toBe(true);
      expect(await repo.drop(HASH, "again")).toBe(false);
      expect(await repo.settle({ hash: HASH, status: "confirmed", txHash: "0x1", confirmedBlock: 9, receipt: {} })).toBe(true);
      expect(await repo.drop(HASH, "late")).toBe(false);
      expect(await repo.settle({ hash: HASH, status: "reverted", receipt: {} })).toBe(false);
      expect(await prisma.userOperation.findUnique({ where: { hash: HASH } })).toEqual(expect.objectContaining({ status: "confirmed", droppedAt: null, droppedReason: null, confirmedBlock: 9 }));
    });

    it("reschedule counts attempts and hides the op until it is due", async () => {
      const acct = await account();
      await prisma.userOperation.create({ data: { hash: HASH, smartAccountId: acct.id, chainId: CHAIN, status: "pending" } });
      const repo = new ReceiptsRepository(db());
      await repo.reschedule(HASH, new Date(Date.now() + 60_000), "bundler down");
      expect(await repo.listDue(10)).toHaveLength(0);
      expect(await repo.listDue(10, new Date(Date.now() + 61_000))).toHaveLength(1);
      expect(await prisma.userOperation.findUnique({ where: { hash: HASH } })).toEqual(expect.objectContaining({ trackAttempts: 1, lastTrackError: "bundler down" }));
    });

    it("app re-posting 'pending' cannot reopen a confirmed op (the endless re-tracking bug)", async () => {
      const acct = await account();
      await prisma.userOperation.create({ data: { hash: HASH, smartAccountId: acct.id, chainId: CHAIN, status: "confirmed", txHash: "0x1" } });
      const repo = new UserOpsRepository(db());
      await repo.upsertUserOperation({ hash: HASH, smartAccountAddress: SENDER, chainId: CHAIN, status: "pending", calldata: "0x", txHash: "0x2" }, acct.id);
      expect(await prisma.userOperation.findUnique({ where: { hash: HASH } })).toEqual(expect.objectContaining({ status: "confirmed", txHash: "0x1" }));
    });

    it("indexer confirmation clears a previous 'dropped' verdict", async () => {
      const acct = await account();
      await prisma.userOperation.create({ data: { hash: HASH, smartAccountId: acct.id, chainId: CHAIN, status: "dropped", droppedAt: new Date(), droppedReason: "timeout" } });
      const repo = new IndexerRepository(db());
      const result = await repo.upsertIndexedUserOperation({ hash: HASH, smartAccountId: acct.id, chainId: CHAIN, status: "confirmed", txHash: "0x9", confirmedBlock: 7, receipt: {} });
      expect(result).toEqual({ changed: true, statusChanged: true });
      expect(await prisma.userOperation.findUnique({ where: { hash: HASH } })).toEqual(expect.objectContaining({ status: "confirmed", droppedAt: null, droppedReason: null }));
    });
  });

  describe("address case", () => {
    it("finds an account stored checksummed when asked in lowercase (and the reverse), and never duplicates it", async () => {
      const checksummed = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
      const repo = new AccountsRepository(db());
      await repo.upsertSmartAccount({ address: checksummed, ownerEoa: "0xaa", chainId: CHAIN, salt: "0x" });
      expect(await repo.getLedger(checksummed.toLowerCase(), CHAIN)).toEqual(expect.objectContaining({ ethBalanceWei: "0" }));
      expect(await repo.findSmartAccount(checksummed.toUpperCase().replace("0X", "0x"), CHAIN)).not.toBeNull();
      await repo.upsertSmartAccount({ address: checksummed.toLowerCase(), ownerEoa: "0xbb", chainId: CHAIN, salt: "0x" });
      expect(await prisma.smartAccount.count()).toBe(1);
      expect((await prisma.smartAccount.findFirst())?.ownerEoa).toBe("0xbb");
      expect(await repo.listSmartAccounts(checksummed.toLowerCase())).toHaveLength(1);
    });
  });

  describe("WebhookRepository", () => {
    it("dedupes deliveries and leases each event to exactly one of several concurrent workers", async () => {
      const repo = new WebhookRepository(db());
      const event = { provider: "alchemy", externalId: "e1", webhookId: "w", chainId: CHAIN, hintFromBlock: 1, hintToBlock: 2, hintAddresses: [], payload: { a: 1 } };
      expect(await repo.insertEvent(event)).toBe(true);
      expect(await repo.insertEvent(event)).toBe(false);
      for (let i = 2; i <= 10; i += 1) await repo.insertEvent({ ...event, externalId: `e${i}` });
      const claims = await Promise.all([repo.claimDue(10, 60_000), repo.claimDue(10, 60_000), repo.claimDue(10, 60_000)]);
      const ids = claims.flat().map((e) => e.id);
      expect(ids).toHaveLength(10);
      expect(new Set(ids).size).toBe(10);
      expect(await repo.claimDue(10, 60_000)).toHaveLength(0);
      expect(await repo.claimDue(10, 60_000, new Date(Date.now() + 61_000))).toHaveLength(10);
    });
  });
});

import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import type { UpsertSmartAccountInput } from "./accounts.types";
import type { LedgerPatch, MarketDataPatch } from "../common/chain-reader";
import { ACCOUNT_ORDER, accountWhere, addressEquals } from "../common/account-lookup";

/**
 * Cached ledger fields grouped by what one read answers. Each group carries the block it was read at, so a late answer
 * from a lagging node (or a slower, older sync) cannot overwrite a newer value.
 */
export const LEDGER_FIELD_GROUPS = {
  eth: ["ethBalanceWei"],
  usdc: ["usdcBalanceWei"],
  allowance: ["paymasterAllowanceWei"],
  deployed: ["isDeployed"],
  session: ["hasSessionKeyModule"],
  aave: ["aaveDepositedWei", "aaveEarningsWei"]
} as const satisfies Record<string, readonly (keyof LedgerPatch)[]>;

type LedgerGroup = keyof typeof LEDGER_FIELD_GROUPS;
type LedgerBlocks = Partial<Record<LedgerGroup, [number, number]>>;

/** A recorded block older than this no longer blocks writes: covers reorgs and a dev chain that was reset. */
const GUARD_TTL_MS = Number(process.env.LEDGER_BLOCK_GUARD_TTL_MS) > 0 ? Number(process.env.LEDGER_BLOCK_GUARD_TTL_MS) : 120_000;

const LEDGER_SELECT = Object.fromEntries(Object.values(LEDGER_FIELD_GROUPS).flat().map((field) => [field, true])) as Record<string, true>;

/** Names of the patched fields whose value differs from what is stored (undefined patch fields are ignored). */
export function changedFields(before: Record<string, unknown> | null, patch: Record<string, unknown>): string[] {
  if (!before) return Object.keys(LEDGER_SELECT).filter((field) => patch[field] !== undefined);
  return Object.keys(LEDGER_SELECT).filter((field) => patch[field] !== undefined && patch[field] !== before[field]);
}

export function parseLedgerBlocks(value: unknown): LedgerBlocks {
  const out: LedgerBlocks = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const group of Object.keys(LEDGER_FIELD_GROUPS) as LedgerGroup[]) {
    const entry = (value as Record<string, unknown>)[group];
    if (Array.isArray(entry) && Number.isSafeInteger(entry[0]) && Number.isSafeInteger(entry[1])) out[group] = [entry[0] as number, entry[1] as number];
  }
  return out;
}

export interface GuardedLedgerResult {
  applied: LedgerGroup[];
  /** Groups left alone because the stored value was read at a newer block. */
  skipped: LedgerGroup[];
  /** Ledger fields whose stored value actually changed (what clients care about; a re-read of the same value is not news). */
  changed: string[];
}

@Injectable()
export class AccountsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Accounts whose cached ledger is older than `staleBefore`, split by activity so the scheduler can apply a
   * different interval to each tier. "Active" means created recently or with a UserOperation recently; everything
   * else is dormant and only gets the slow full pass. Oldest first, so a busy tier cannot starve itself.
   */
  async listSyncCandidates(input: { tier: "active" | "inactive"; activeSince: Date; staleBefore: Date; limit: number }) {
    const activity: Prisma.SmartAccountWhereInput = {
      OR: [{ deployedAt: { gte: input.activeSince } }, { userOps: { some: { createdAt: { gte: input.activeSince } } } }]
    };
    return this.prisma.smartAccount.findMany({
      where: {
        AND: [input.tier === "active" ? activity : { NOT: activity }, { OR: [{ ledgerUpdatedAt: null }, { ledgerUpdatedAt: { lt: input.staleBefore } }] }]
      },
      orderBy: [{ ledgerUpdatedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
      take: input.limit,
      select: { address: true, chainId: true, ledgerUpdatedAt: true, _count: { select: { webhookSubscriptions: true } } }
    });
  }

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId } });
  }

  async upsertSmartAccount(input: UpsertSmartAccountInput) {
    const existing = await this.prisma.smartAccount.findFirst({ where: accountWhere(input.address, input.chainId), orderBy: ACCOUNT_ORDER });
    if (existing) {
      return this.prisma.smartAccount.update({
        where: { id: existing.id },
        data: { ownerEoa: input.ownerEoa, salt: input.salt, deployedAt: input.deployedAt }
      });
    }
    return this.prisma.smartAccount.create({ data: input });
  }

  findSmartAccount(address: string, chainId: number) {
    return this.prisma.smartAccount.findFirst({ where: accountWhere(address, chainId), orderBy: ACCOUNT_ORDER });
  }

  listSmartAccounts(address: string) {
    return this.prisma.smartAccount.findMany({
      where: { address: addressEquals(address) },
      orderBy: [{ chainId: "asc" }]
    });
  }

  listHistory(address: string, chainId: number, take: number) {
    return this.prisma.userOperation.findMany({
      where: {
        chainId,
        smartAccount: { address: addressEquals(address) }
      },
      orderBy: [{ createdAt: "desc" }],
      take
    });
  }

  // ─── Ledger sync methods ────────────────────────────────────────────────

  updateLedger(accountId: number, patch: LedgerPatch) {
    const data: Record<string, unknown> = {};
    if (patch.isDeployed !== undefined)           data["isDeployed"]            = patch.isDeployed;
    if (patch.hasSessionKeyModule !== undefined)  data["hasSessionKeyModule"]   = patch.hasSessionKeyModule;
    if (patch.ethBalanceWei !== undefined)        data["ethBalanceWei"]         = patch.ethBalanceWei;
    if (patch.usdcBalanceWei !== undefined)       data["usdcBalanceWei"]        = patch.usdcBalanceWei;
    if (patch.paymasterAllowanceWei !== undefined)data["paymasterAllowanceWei"] = patch.paymasterAllowanceWei;
    if (patch.aaveDepositedWei !== undefined)     data["aaveDepositedWei"]      = patch.aaveDepositedWei;
    if (patch.aaveEarningsWei !== undefined)      data["aaveEarningsWei"]       = patch.aaveEarningsWei;
    if (patch.ledgerUpdatedAt !== undefined)      data["ledgerUpdatedAt"]       = patch.ledgerUpdatedAt;
    if (Object.keys(data).length === 0) return Promise.resolve();
    return this.prisma.smartAccount.update({ where: { id: accountId }, data });
  }


  /**
   * Writes the patch only for the fields whose stored value was read at the same or an older block. The row is locked
   * for the read-decide-write so two syncs for one account (webhook, receipt, interval, browser) cannot interleave.
   * `block` undefined (a node that could not tell) writes without recording a block.
   */
  async updateLedgerGuarded(accountId: number, patch: LedgerPatch, block: number | undefined, nowMs = Date.now()): Promise<GuardedLedgerResult> {
    if (block === undefined) {
      const before = await this.prisma.smartAccount.findUnique({ where: { id: accountId }, select: LEDGER_SELECT });
      await this.updateLedger(accountId, patch);
      return {
        applied: (Object.keys(LEDGER_FIELD_GROUPS) as LedgerGroup[]).filter((g) => LEDGER_FIELD_GROUPS[g].some((f) => patch[f] !== undefined)),
        skipped: [],
        changed: changedFields(before, patch as Record<string, unknown>)
      };
    }
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ ledgerBlocks: unknown }>>`SELECT "ledgerBlocks" FROM "SmartAccount" WHERE "id" = ${accountId} FOR UPDATE`;
      if (rows.length === 0) return { applied: [], skipped: [], changed: [] };
      const before = await tx.smartAccount.findUnique({ where: { id: accountId }, select: LEDGER_SELECT });
      const blocks = parseLedgerBlocks(rows[0].ledgerBlocks);
      const data: Record<string, unknown> = {};
      const applied: LedgerGroup[] = [];
      const skipped: LedgerGroup[] = [];
      for (const group of Object.keys(LEDGER_FIELD_GROUPS) as LedgerGroup[]) {
        const fields = LEDGER_FIELD_GROUPS[group].filter((field) => patch[field] !== undefined);
        if (fields.length === 0) continue;
        const stored = blocks[group];
        if (stored && block < stored[0] && nowMs - stored[1] < GUARD_TTL_MS) {
          skipped.push(group);
          continue;
        }
        for (const field of fields) data[field] = patch[field];
        blocks[group] = [block, nowMs];
        applied.push(group);
      }
      if (applied.length > 0) {
        await tx.smartAccount.update({
          where: { id: accountId },
          data: { ...data, ledgerUpdatedAt: patch.ledgerUpdatedAt ?? new Date(nowMs), ledgerBlocks: blocks as unknown as Prisma.InputJsonValue }
        });
      }
      const appliedPatch: LedgerPatch = {};
      for (const group of applied) for (const field of LEDGER_FIELD_GROUPS[group]) (appliedPatch as Record<string, unknown>)[field] = patch[field];
      return { applied, skipped, changed: changedFields(before, appliedPatch as Record<string, unknown>) };
    }, { timeout: 8_000 });
  }

  /** Highest confirmed block of a user operation mined in this transaction (undefined when we do not know it). */
  async findConfirmedBlockByTx(chainId: number, txHash: string): Promise<number | undefined> {
    const op = await this.prisma.userOperation.findFirst({
      where: { chainId, txHash: { equals: txHash, mode: "insensitive" }, confirmedBlock: { not: null } },
      orderBy: { confirmedBlock: "desc" },
      select: { confirmedBlock: true }
    });
    return op?.confirmedBlock ?? undefined;
  }

  /** Load a Chain row including its ChainContract child rows. */
  findChainWithContracts(chainId: number) {
    return this.prisma.chain.findUnique({
      where: { chainId },
      include: { contracts: true },
    });
  }

  upsertChainMarketData(chainId: number, patch: MarketDataPatch) {
    const data: Record<string, unknown> = {};
    if (patch.ethPriceUsd !== undefined)    data["ethPriceUsd"]    = patch.ethPriceUsd;
    if (patch.usdcPriceUsd !== undefined)   data["usdcPriceUsd"]   = patch.usdcPriceUsd;
    if (patch.aaveApyBps !== undefined)     data["aaveApyBps"]     = patch.aaveApyBps;
    if (patch.aaveLiquidity !== undefined)  data["aaveLiquidity"]  = patch.aaveLiquidity;
    if (patch.priceUpdatedAt !== undefined) data["priceUpdatedAt"] = patch.priceUpdatedAt;
    if (patch.aaveUpdatedAt !== undefined)  data["aaveUpdatedAt"]  = patch.aaveUpdatedAt;
    if (Object.keys(data).length === 0) return Promise.resolve();
    return this.prisma.chainMarketData.upsert({
      where: { chainId },
      create: { chainId, ...data },
      update: data,
    });
  }

  getChainMarketData(chainId: number) {
    return this.prisma.chainMarketData.findUnique({ where: { chainId } });
  }

  getLedger(address: string, chainId: number) {
    return this.prisma.smartAccount.findFirst({
      where: accountWhere(address, chainId),
      orderBy: ACCOUNT_ORDER,
      select: {
        isDeployed: true,
        hasSessionKeyModule: true,
        ethBalanceWei: true,
        usdcBalanceWei: true,
        paymasterAllowanceWei: true,
        aaveDepositedWei: true,
        aaveEarningsWei: true,
        ledgerUpdatedAt: true,
        ledgerBlocks: true,
      },
    });
  }
}

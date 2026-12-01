import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import type { SponsorPolicy } from "./proxy.config";
import { checkBudget, type PolicyVerdict } from "./sponsor-policy";

export interface ReservationInput {
  chainId: number;
  sender: string;
  nonce: string;
  mode: string;
  paymaster: string;
  maxCostWei: bigint;
  requestedBy: string;
}

const DAY_MS = 24 * 60 * 60_000;

@Injectable()
export class SponsorshipRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Checks the rolling 24h budgets and records the reservation in one transaction, serialised per chain with a
   * Postgres advisory lock, so two concurrent requests cannot both squeeze under the same limit. A request for the
   * same (chain, sender, nonce) replaces the earlier reservation instead of counting twice (wallets re-sign).
   */
  async reserve(input: ReservationInput, policy: SponsorPolicy, now = new Date()): Promise<PolicyVerdict & { id?: number }> {
    const sender = input.sender.toLowerCase();
    const since = new Date(now.getTime() - DAY_MS);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`paymaster-sponsorship:${input.chainId}`}))`;
      const others = { NOT: { sender, nonce: input.nonce } };
      const [account, chain] = await Promise.all([
        tx.paymasterSponsorship.aggregate({
          where: { chainId: input.chainId, sender, createdAt: { gte: since }, ...others },
          _count: { _all: true },
          _sum: { maxCostWei: true }
        }),
        tx.paymasterSponsorship.aggregate({
          where: { chainId: input.chainId, createdAt: { gte: since }, ...others },
          _sum: { maxCostWei: true }
        })
      ]);
      const verdict = checkBudget({
        accountOps: account._count._all,
        accountWei: BigInt((account._sum.maxCostWei ?? new Prisma.Decimal(0)).toFixed(0)),
        chainWei: BigInt((chain._sum.maxCostWei ?? new Prisma.Decimal(0)).toFixed(0))
      }, input.maxCostWei, policy);
      if (!verdict.ok) return verdict;

      const data = {
        mode: input.mode,
        paymaster: input.paymaster.toLowerCase(),
        maxCostWei: new Prisma.Decimal(input.maxCostWei.toString()),
        requestedBy: input.requestedBy.toLowerCase(),
        userOpHash: null,
        createdAt: now
      };
      const row = await tx.paymasterSponsorship.upsert({
        where: { chainId_sender_nonce: { chainId: input.chainId, sender, nonce: input.nonce } },
        update: data,
        create: { chainId: input.chainId, sender, nonce: input.nonce, ...data }
      });
      return { ...verdict, id: row.id };
    });
  }

  attachHash(id: number, userOpHash: string) {
    return this.prisma.paymasterSponsorship.update({ where: { id }, data: { userOpHash: userOpHash.toLowerCase() } });
  }

  /** Gives the budget back when the upstream paymaster refused or failed after we reserved. */
  release(id: number) {
    return this.prisma.paymasterSponsorship.deleteMany({ where: { id } });
  }

  async usageToday(chainId: number, now = new Date()) {
    const since = new Date(now.getTime() - DAY_MS);
    const result = await this.prisma.paymasterSponsorship.aggregate({
      where: { chainId, createdAt: { gte: since } },
      _count: { _all: true },
      _sum: { maxCostWei: true }
    });
    return { operations: result._count._all, maxCostWei: (result._sum.maxCostWei ?? new Prisma.Decimal(0)).toFixed(0) };
  }
}

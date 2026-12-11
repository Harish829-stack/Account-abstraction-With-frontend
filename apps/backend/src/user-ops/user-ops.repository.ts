import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import type { UpdateUserOperationStatusInput, UpsertUserOperationInput } from "./user-ops.types";
import { ACCOUNT_ORDER, accountWhere, addressEquals } from "../common/account-lookup";

@Injectable()
export class UserOpsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId } });
  }

  findSmartAccount(address: string, chainId: number) {
    return this.prisma.smartAccount.findFirst({ where: accountWhere(address, chainId), orderBy: ACCOUNT_ORDER });
  }

  async upsertSmartAccount(address: string, ownerEoa: string, chainId: number) {
    const existing = await this.prisma.smartAccount.findFirst({ where: accountWhere(address, chainId), orderBy: ACCOUNT_ORDER });
    if (existing) return this.prisma.smartAccount.update({ where: { id: existing.id }, data: { ownerEoa } });
    return this.prisma.smartAccount.create({ data: { address, ownerEoa, chainId, salt: "0x" } });
  }

  async upsertUserOperation(input: UpsertUserOperationInput, smartAccountId: number) {
    const receipt = this.toJson(input.receipt);
    const existing = await this.prisma.userOperation.findUnique({ where: { hash: input.hash }, select: { status: true } });
    const status = mergeStatus(existing?.status, input.status);
    const settled = existing && status === existing.status && (status === "confirmed" || status === "reverted");
    return this.prisma.userOperation.upsert({
      where: { hash: input.hash },
      update: {
        label: input.label,
        status,
        // A settled operation keeps its on-chain facts; an app re-posting it cannot rewrite them.
        ...(settled ? {} : { txHash: input.txHash, receipt }),
        calldata: input.calldata,
        smartAccountId,
        chainId: input.chainId,
        // Resubmitting a dropped operation (same hash) restarts tracking.
        ...(existing?.status === "dropped" && status === "pending"
          ? { droppedAt: null, droppedReason: null, trackAttempts: 0, nextCheckAt: null, lastTrackError: null }
          : {})
      },
      create: {
        hash: input.hash,
        label: input.label,
        status: input.status,
        submittedVia: "client",
        txHash: input.txHash,
        calldata: input.calldata,
        receipt,
        smartAccountId,
        chainId: input.chainId
      },
      include: { smartAccount: true }
    });
  }

  updateUserOperationStatus(input: UpdateUserOperationStatusInput) {
    return this.prisma.userOperation.update({
      where: { hash: input.hash },
      data: {
        status: input.status,
        txHash: input.txHash,
        confirmedBlock: input.confirmedBlock,
        confirmedAt: input.confirmedAt,
        droppedAt: input.droppedAt,
        receipt: this.toJson(input.receipt)
      },
      include: { smartAccount: true }
    });
  }

  listUserOperations(smartAccountAddress: string, chainId: number, take: number) {
    return this.prisma.userOperation.findMany({
      where: {
        chainId,
        smartAccount: { address: addressEquals(smartAccountAddress) }
      },
      orderBy: [{ createdAt: "desc" }],
      take,
      include: { smartAccount: true }
    });
  }

  findUserOperation(hash: string) {
    return this.prisma.userOperation.findUnique({
      where: { hash },
      include: { smartAccount: true }
    });
  }

  private toJson(value: unknown): Prisma.InputJsonValue | undefined {
    return value === undefined ? undefined : (value as Prisma.InputJsonValue);
  }
}

/**
 * Status changes reported by apps may only move forward. Without this an app re-posting "pending" for an operation
 * the tracker had already settled put it back in the queue, where it was tracked (and dropped) again and again.
 *   pending -> anything; dropped -> pending (resubmitted) or a final state; confirmed/reverted are final.
 */
export function mergeStatus(current: string | undefined, incoming: UpsertUserOperationInput["status"]): UpsertUserOperationInput["status"] {
  if (!current) return incoming;
  if (current === "confirmed" || current === "reverted") return current;
  if (current === "dropped" && incoming === "dropped") return current;
  return incoming;
}

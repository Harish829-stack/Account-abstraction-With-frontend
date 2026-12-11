import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class ActionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({
      where: { chainId },
      include: { contracts: true }
    });
  }

  findUserOperation(hash: string) {
    return this.prisma.userOperation.findUnique({
      where: { hash },
      include: { smartAccount: true }
    });
  }

  findSharedContract(key: string) {
    return this.prisma.sharedContract.findUnique({ where: { key } });
  }

  async updateUserOperationReceipt(
    hash: string,
    input: { status: "confirmed" | "reverted"; txHash: string; receipt: unknown }
  ): Promise<void> {
    // updateMany: the op may not be stored (app never reported it); that is not an error for an on-chain-verified receipt.
    await this.prisma.userOperation.updateMany({
      where: { hash },
      data: {
        status: input.status,
        txHash: input.txHash,
        receipt: input.receipt as object,
        confirmedAt: new Date()
      }
    });
  }
}


import { readSmartSessionRecord } from "./smart-sessions";
import type { Prisma } from "@prisma/client";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import type { CreateAgentInput, RevokeAgentInput } from "./agents.types";
import { ACCOUNT_ORDER, accountWhere } from "../common/account-lookup";

@Injectable()
export class AgentsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId } });
  }

  /** Remembers what a signature will spend. Idempotent per operation (a repeated sign for the same hash is one row). */
  async recordPendingSpend(sessionKeyId: number, userOpHash: string, amount: bigint): Promise<void> {
    await this.prisma.agentSpend.upsert({
      where: { userOpHash: userOpHash.toLowerCase() },
      create: { userOpHash: userOpHash.toLowerCase(), sessionKeyId, amount: amount.toString() },
      update: {}
    });
  }

  /**
   * Settles one operation's spend exactly once. "settled" adds it to the agent's used amount and operation count;
   * "void" (dropped, never included) discards it. Returns the agent's account when something changed, else null
   * (unknown operation, not an agent's, or already settled by an earlier delivery of the same event).
   */
  async settleSpend(userOpHash: string, outcome: "settled" | "void") {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.agentSpend.updateMany({
        where: { userOpHash: userOpHash.toLowerCase(), status: "pending" },
        data: { status: outcome, settledAt: new Date() }
      });
      if (claimed.count === 0) return null;
      const spend = await tx.agentSpend.findUnique({ where: { userOpHash: userOpHash.toLowerCase() }, include: { sessionKey: { include: { smartAccount: true } } } });
      if (!spend) return null;
      if (outcome === "settled") {
        // numeric arithmetic: wei amounts exceed what a JS number or a 64-bit integer can hold.
        await tx.$executeRaw`UPDATE "SessionKey" SET "spentUnits" = ("spentUnits"::numeric + ${spend.amount}::numeric)::text, "usesCount" = "usesCount" + 1 WHERE "id" = ${spend.sessionKeyId}`;
      }
      return spend.sessionKey.smartAccount;
    });
  }

  findChainWithContracts(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId }, include: { contracts: true } });
  }

  findSmartAccount(address: string, chainId: number) {
    return this.prisma.smartAccount.findFirst({ where: accountWhere(address, chainId), orderBy: ACCOUNT_ORDER });
  }

  async upsertSmartAccount(address: string, ownerEoa: string, chainId: number) {
    const existing = await this.prisma.smartAccount.findFirst({ where: accountWhere(address, chainId), orderBy: ACCOUNT_ORDER });
    if (existing) return this.prisma.smartAccount.update({ where: { id: existing.id }, data: { ownerEoa } });
    return this.prisma.smartAccount.create({ data: { address, ownerEoa, chainId, salt: "0x" } });
  }

  upsertAgent(input: CreateAgentInput, smartAccountId: number, rawPermissions?: Prisma.InputJsonValue) {
    const keyAddress = input.agentAddress;
    const raw = rawPermissions ?? this.toRawPermissions(input);
    return this.prisma.sessionKey.upsert({
      where: { smartAccountId_keyAddress: { smartAccountId, keyAddress } },
      update: {
        privateKey: input.privateKey,
        name: input.name,
        scope: input.scope,
        maxAmount: input.maxAmount,
        maxValueWei: input.maxValueWei || "0",
        target: input.target || "0x0000000000000000000000000000000000000000",
        selector: input.selector || "0x00000000",
        validAfter: input.validAfter || 0,
        validUntil: input.validUntil || 0,
        txHashInstall: input.txHashInstall,
        rawPermissions: raw
      },
      create: {
        smartAccountId,
        keyAddress,
        privateKey: input.privateKey,
        name: input.name,
        groupId: input.groupId,
        scope: input.scope,
        status: "pending",
        allowedTargets: input.target ? [input.target] : [],
        target: input.target || "0x0000000000000000000000000000000000000000",
        selector: input.selector || "0x00000000",
        maxValueWei: input.maxValueWei || "0",
        maxAmount: input.maxAmount,
        validAfter: input.validAfter || 0,
        validUntil: input.validUntil || 0,
        txHashInstall: input.txHashInstall,
        rawPermissions: raw
      }
    });
  }

  /** Smart Sessions agents: the stored session is authoritative; only status/tx fields change. */
  activateSmartSessionAgent(smartAccountId: number, agentAddress: string, txHashInstall?: string) {
    return this.prisma.sessionKey.update({
      where: { smartAccountId_keyAddress: { smartAccountId, keyAddress: agentAddress } },
      data: { status: "active", revoked: false, txHashInstall, authorizedAt: new Date(), revokedAt: null, txHashRevoke: null }
    });
  }

  revokeAgent(input: RevokeAgentInput, smartAccountId: number) {
    return this.prisma.sessionKey.update({
      where: { smartAccountId_keyAddress: { smartAccountId, keyAddress: input.agentAddress } },
      data: {
        status: "revoked",
        revoked: true,
        privateKey: null,
        txHashRevoke: input.txHashRevoke,
        revokedAt: new Date()
      }
    });
  }

  revokeAllAgents(smartAccountId: number, txHashRevoke?: string) {
    return this.prisma.sessionKey.updateMany({
      where: { smartAccountId, revoked: false },
      data: {
        status: "revoked",
        revoked: true,
        privateKey: null,
        txHashRevoke,
        revokedAt: new Date()
      }
    });
  }

  /**
   * Nexus 1.3.3: every usable agent is a SmartSessions session, so only expiry is reconciled here
   * (on-chain enablement is checked at signing time with isPermissionEnabled). Rows from the retired
   * SessionKeyValidator are revoked and their keys wiped.
   */
  async reconcileAgentsWithChain(smartAccountId: number) {
    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);

    return this.prisma.$transaction(async (tx) => {
      const agents = await tx.sessionKey.findMany({ where: { smartAccountId } });

      for (const agent of agents) {
        if (!readSmartSessionRecord(agent.rawPermissions)) {
          if (!agent.revoked || agent.privateKey) {
            await tx.sessionKey.update({
              where: { id: agent.id },
              data: { status: "revoked", revoked: true, privateKey: null, revokedAt: agent.revokedAt || now }
            });
          }
          continue;
        }
        if (agent.validUntil > 0 && agent.validUntil < nowSeconds && !agent.revoked && agent.status !== "expired") {
          await tx.sessionKey.update({ where: { id: agent.id }, data: { status: "expired", privateKey: null } });
        }
      }

      return tx.sessionKey.findMany({
        where: { smartAccountId },
        orderBy: [{ createdAt: "desc" }]
      });
    });
  }

  listAgents(smartAccountId: number) {
    return this.prisma.sessionKey.findMany({
      where: { smartAccountId },
      orderBy: [{ createdAt: "desc" }]
    });
  }

  findAgent(smartAccountId: number, agentAddress: string) {
    return this.prisma.sessionKey.findUnique({
      where: { smartAccountId_keyAddress: { smartAccountId, keyAddress: agentAddress } }
    });
  }

  private toRawPermissions(input: Partial<CreateAgentInput>) {
    return {
      scope: "scope" in input ? input.scope : undefined,
      target: input.target,
      selector: input.selector,
      maxAmount: "maxAmount" in input ? input.maxAmount : undefined,
      maxValueWei: input.maxValueWei,
      validAfter: input.validAfter,
      validUntil: input.validUntil
    };
  }
}

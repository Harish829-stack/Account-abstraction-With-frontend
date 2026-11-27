import type { Prisma } from "@prisma/client";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthorizeAgentInput, CreateAgentInput, RevokeAgentInput } from "./agents.types";

@Injectable()
export class AgentsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findChain(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId } });
  }

  findChainWithContracts(chainId: number) {
    return this.prisma.chain.findUnique({ where: { chainId }, include: { contracts: true } });
  }

  findSmartAccount(address: string, chainId: number) {
    return this.prisma.smartAccount.findUnique({
      where: { chainId_address: { chainId, address } }
    });
  }

  upsertSmartAccount(address: string, ownerEoa: string, chainId: number) {
    return this.prisma.smartAccount.upsert({
      where: { chainId_address: { chainId, address } },
      update: { ownerEoa },
      create: {
        address,
        ownerEoa,
        chainId,
        salt: "0x"
      }
    });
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

  authorizeAgent(input: AuthorizeAgentInput, smartAccountId: number) {
    return this.prisma.sessionKey.update({
      where: { smartAccountId_keyAddress: { smartAccountId, keyAddress: input.agentAddress } },
      data: {
        status: "active",
        revoked: false,
        target: input.target || undefined,
        selector: input.selector || undefined,
        allowedTargets: input.target ? [input.target] : undefined,
        maxValueWei: input.maxValueWei || undefined,
        validAfter: input.validAfter,
        validUntil: input.validUntil,
        txHashInstall: input.txHashInstall,
        authorizedAt: new Date(),
        revokedAt: null,
        txHashRevoke: null,
        rawPermissions: this.toRawPermissions(input)
      }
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

  async reconcileAgentsWithChain(
    smartAccountId: number,
    moduleInstalled: boolean,
    activeAgentAddresses: string[]
  ) {
    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const activeSet = new Set(activeAgentAddresses.map((address) => address.toLowerCase()));

    return this.prisma.$transaction(async (tx) => {
      const agents = await tx.sessionKey.findMany({ where: { smartAccountId } });

      for (const agent of agents) {
        // The legacy SessionKeyValidator view says nothing about Smart Sessions agents; only expiry applies to them.
        if ((agent.rawPermissions as { validatorType?: string } | null)?.validatorType === "smart-sessions") {
          if (agent.validUntil > 0 && agent.validUntil < nowSeconds && !agent.revoked && agent.status !== "expired") {
            await tx.sessionKey.update({ where: { id: agent.id }, data: { status: "expired", privateKey: null } });
          }
          continue;
        }
        const isObservedActive = activeSet.has(agent.keyAddress.toLowerCase());
        const isExpired = agent.validUntil > 0 && agent.validUntil < nowSeconds;

        if (!moduleInstalled || (!isObservedActive && agent.status === "active" && !agent.revoked)) {
          await tx.sessionKey.update({
            where: { id: agent.id },
            data: {
              status: "revoked",
              revoked: true,
              privateKey: null,
              revokedAt: agent.revokedAt || now
            }
          });
          continue;
        }

        if (isExpired && !agent.revoked) {
          await tx.sessionKey.update({
            where: { id: agent.id },
            data: {
              status: "expired",
              privateKey: null
            }
          });
          continue;
        }

        if (isObservedActive && !agent.revoked && agent.status !== "active") {
          await tx.sessionKey.update({
            where: { id: agent.id },
            data: {
              status: "active",
              authorizedAt: agent.authorizedAt || now
            }
          });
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

  private toRawPermissions(input: Partial<CreateAgentInput | AuthorizeAgentInput>) {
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

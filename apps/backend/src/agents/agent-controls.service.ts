import { ForbiddenException, Inject, Injectable, Logger, Optional, ServiceUnavailableException } from "@nestjs/common";
import { EventBus } from "../events/event-bus";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

export const PLATFORM_KEY = "platform";
export const accountKey = (chainId: number, account: string) => `account:${chainId}:${account.toLowerCase()}`;

export type DecisionActor = "signer" | "chatbot" | "financial-agent";
export interface DecisionEntry {
  chainId: number;
  smartAccount: string;
  agentAddress?: string | null;
  actor: DecisionActor;
  event: string;
  reason?: string | null;
  userOpHash?: string | null;
  callDataHash?: string | null;
  model?: string | null;
  promptHash?: string | null;
  details?: Prisma.InputJsonValue;
}

const envNumber = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Thrown when agent signing is stopped; carries a stable code for clients. */
export class AgentsPausedException extends ForbiddenException {
  constructor(scope: "platform" | "account", reason?: string | null) {
    super({ code: scope === "platform" ? "AGENTS_PAUSED_PLATFORM" : "AGENTS_PAUSED_ACCOUNT",
      message: scope === "platform" ? "Assistants are paused for everyone right now." : "Assistants are paused for this account.",
      reason: reason ?? undefined });
  }
}

/**
 * Kill switches (platform, per account, automatic) and the agent decision log.
 * Industry pattern: a policy layer in front of the signer that can stop all signing instantly without a transaction,
 * plus an audit trail of every allow/deny with enough context to reconstruct why.
 */
@Injectable()
export class AgentControlsService {
  private readonly logger = new Logger(AgentControlsService.name);

  constructor(private readonly prisma: PrismaService, @Optional() @Inject(EventBus) private readonly bus?: EventBus) {}

  /** Throws if signing is stopped by env (hard stop), the platform switch or the account switch. */
  async assertActive(chainId: number, account: string): Promise<void> {
    if (process.env.AGENT_SIGNING_DISABLED === "true") {
      throw new ServiceUnavailableException({ code: "AGENTS_PAUSED_PLATFORM", message: "Assistants are paused for everyone right now." });
    }
    const switches = await this.prisma.agentKillSwitch.findMany({ where: { key: { in: [PLATFORM_KEY, accountKey(chainId, account)] }, paused: true } });
    const platform = switches.find((s) => s.key === PLATFORM_KEY);
    if (platform) throw new AgentsPausedException("platform", platform.reason);
    if (switches.length) throw new AgentsPausedException("account", switches[0].reason);
  }

  async setPause(key: string, paused: boolean, reason: string | null, source: "admin" | "owner" | "auto", updatedBy: string | null) {
    const row = await this.prisma.agentKillSwitch.upsert({
      where: { key },
      create: { key, paused, reason, source, updatedBy },
      update: { paused, reason, source, updatedBy }
    });
    return { key: row.key, paused: row.paused, reason: row.reason, source: row.source, updatedAt: row.updatedAt.toISOString() };
  }

  async status(chainId: number, account: string) {
    const rows = await this.prisma.agentKillSwitch.findMany({ where: { key: { in: [PLATFORM_KEY, accountKey(chainId, account)] } } });
    const view = (key: string) => {
      const row = rows.find((r) => r.key === key);
      return { paused: Boolean(row?.paused) || (key === PLATFORM_KEY && process.env.AGENT_SIGNING_DISABLED === "true"),
        reason: row?.reason ?? null, source: row?.source ?? null, updatedAt: row?.updatedAt?.toISOString() ?? null };
    };
    return { platform: view(PLATFORM_KEY), account: view(accountKey(chainId, account)) };
  }

  /** An agent decision (signed, denied, paused) changes what the owner sees: usage, activity, pause state. */
  private async announce(chainId: number, smartAccount: string): Promise<void> {
    if (!this.bus) return;
    try {
      const account = await this.prisma.smartAccount.findFirst({ where: { chainId, address: { equals: smartAccount, mode: "insensitive" } }, select: { ownerEoa: true } });
      if (account) await this.bus.publish({ type: "account.updated", chainId, account: smartAccount, owner: account.ownerEoa, scopes: ["agents", "decisions"], source: "agents" });
    } catch { /* push is best effort */ }
  }

  /** Best effort: the log must never block or fail a signature. */
  async record(entry: DecisionEntry): Promise<void> {
    try {
      await this.prisma.agentDecision.create({ data: { ...entry, smartAccount: entry.smartAccount.toLowerCase(),
        agentAddress: entry.agentAddress?.toLowerCase() ?? null } });
      void this.announce(entry.chainId, entry.smartAccount);
    } catch (error) {
      this.logger.warn(`decision log write failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  /**
   * Automatic pause when an account's agents behave abnormally: many policy denials in a short window (probing or a
   * prompt-injected agent), or more signatures per hour than a person would plausibly ask for.
   * Returns the reason when it paused.
   */
  async checkAnomalies(chainId: number, account: string): Promise<string | null> {
    const smartAccount = account.toLowerCase();
    const denialWindow = new Date(Date.now() - envNumber("AGENT_ANOMALY_WINDOW_MINUTES", 10) * 60_000);
    const [denials, signatures] = await Promise.all([
      this.prisma.agentDecision.count({ where: { chainId, smartAccount, actor: "signer", event: "SIGN_DENIED", createdAt: { gte: denialWindow } } }),
      this.prisma.agentDecision.count({ where: { chainId, smartAccount, actor: "signer", event: "SIGN_ALLOWED", createdAt: { gte: new Date(Date.now() - 3_600_000) } } })
    ]);
    let reason: string | null = null;
    if (denials >= envNumber("AGENT_ANOMALY_MAX_DENIALS", 5)) reason = `automatic: ${denials} refused signing requests in ${envNumber("AGENT_ANOMALY_WINDOW_MINUTES", 10)} minutes`;
    else if (signatures >= envNumber("AGENT_MAX_SIGNATURES_PER_HOUR", 60)) reason = `automatic: ${signatures} agent signatures in the last hour`;
    if (!reason) return null;
    await this.setPause(accountKey(chainId, account), true, reason, "auto", null);
    await this.record({ chainId, smartAccount, actor: "signer", event: "AUTO_PAUSED", reason });
    this.logger.warn(`agents auto-paused for ${chainId}:${smartAccount}: ${reason}`);
    return reason;
  }

  recentDecisions(chainId: number, account: string, limit = 50) {
    return this.prisma.agentDecision.findMany({ where: { chainId, smartAccount: account.toLowerCase() }, orderBy: { createdAt: "desc" }, take: Math.min(200, limit) });
  }
}

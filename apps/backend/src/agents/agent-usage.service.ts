import { runsBackgroundWork } from "../common/process-role";
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { EventBus, type AaEvent } from "../events/event-bus";
import { AgentsRepository } from "./agents.repository";

/**
 * Keeps each agent's used amount and operation count current. Every UserOperation an agent signs is recorded as
 * pending (AgentSpend); this consumer settles it when the operation is included on-chain (confirmed or reverted: the
 * session's policies counted it either way) or voids it when it was dropped. At-least-once delivery is safe because
 * settling is a single compare-and-set per operation. Owners' open wallets are told with `account.updated`.
 */
@Injectable()
export class AgentUsageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentUsageService.name);
  private stop: (() => Promise<void>) | undefined;

  constructor(private readonly agents: AgentsRepository, @Inject(EventBus) private readonly bus: EventBus) {}

  onModuleInit(): void {
    if (!runsBackgroundWork()) return; // PROCESS_ROLE=api: the worker processes consume settlement events
    this.stop = this.bus.consume("agent-usage", `${process.pid}`, (event) => this.handle(event));
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop?.();
  }

  async handle(event: AaEvent): Promise<void> {
    if (!event.userOpHash) return;
    const outcome = event.type === "userop.confirmed" || event.type === "userop.reverted" ? "settled"
      : event.type === "userop.dropped" ? "void" : undefined;
    if (!outcome) return;
    const account = await this.agents.settleSpend(event.userOpHash, outcome);
    if (!account) return;
    this.logger.debug(`Agent spend ${outcome} for ${event.userOpHash}`);
    await this.bus.publish({ type: "account.updated", chainId: account.chainId, account: account.address, owner: account.ownerEoa, scopes: ["agents", "usage"], source: "agent-usage" });
  }
}

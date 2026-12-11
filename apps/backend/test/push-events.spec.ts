import { AgentControlsService } from "../src/agents/agent-controls.service";
import { EventsController } from "../src/events/events.controller";
import { InMemoryEventBus } from "../src/events/event-bus";

const OWNER = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const ACCOUNT = "0x00000000000000000000000000000000000000a1";

describe("agent decisions push account.updated to the owner", () => {
  it("publishes agents+decisions after a decision is logged", async () => {
    const publish = jest.fn(async () => undefined);
    const prisma = { agentDecision: { create: jest.fn(async () => ({})) }, smartAccount: { findFirst: jest.fn(async () => ({ ownerEoa: OWNER })) } };
    const service = new AgentControlsService(prisma as never, { publish } as never);
    await service.record({ chainId: 84532, smartAccount: ACCOUNT, actor: "signer", event: "OWNER_PAUSED" } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: "account.updated", chainId: 84532, owner: OWNER, scopes: ["agents", "decisions"] }));
  });
  it("never fails the log when the push fails", async () => {
    const prisma = { agentDecision: { create: jest.fn(async () => ({})) }, smartAccount: { findFirst: jest.fn(async () => { throw new Error("db"); }) } };
    const service = new AgentControlsService(prisma as never, { publish: jest.fn() } as never);
    await expect(service.record({ chainId: 1, smartAccount: ACCOUNT, actor: "signer", event: "X" } as never)).resolves.toBeUndefined();
  });
});

describe("SSE stream scoping", () => {
  const collect = (sub: string, chainId: number, bus: InMemoryEventBus) => {
    const seen: string[] = [];
    const subscription = new EventsController(bus).stream({ auth: { sub, chainId } } as never).subscribe((m) => { if (m.type !== "ping") seen.push(String(m.type)); });
    return { seen, stop: () => subscription.unsubscribe() };
  };
  it("sends owner events only to the owner, and market events to everyone on that chain", async () => {
    const bus = new InMemoryEventBus();
    const owner = collect(OWNER, 84532, bus);
    const other = collect(OTHER, 84532, bus);
    const wrongChain = collect(OWNER, 1, bus);
    await bus.publish({ type: "balance.changed", chainId: 84532, account: ACCOUNT, owner: OWNER, source: "t" });
    await bus.publish({ type: "account.updated", chainId: 84532, account: ACCOUNT, owner: OWNER, scopes: ["agents"], source: "t" });
    await bus.publish({ type: "market.changed", chainId: 84532, account: "market", source: "t" });
    for (const s of [owner, other, wrongChain]) s.stop();
    expect(owner.seen).toEqual(["balance.changed", "account.updated", "market.changed"]);
    expect(other.seen).toEqual(["market.changed"]);
    expect(wrongChain.seen).toEqual([]);
  });
});

import { AgentControlsService } from "../../src/agents/agent-controls.service";
import type { PrismaService } from "../../src/prisma/prisma.service";

type Row = Record<string, unknown> & { createdAt: Date };

/** AgentControlsService over an in-memory stand-in for the two Prisma tables it uses. */
export function memoryControls() {
  const switches = new Map<string, Record<string, unknown>>();
  const decisions: Row[] = [];
  const matches = (row: Row, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "gte" in (v as object)) return (row[k] as Date) >= (v as { gte: Date }).gte;
    return row[k] === v;
  });
  const prisma = {
    agentKillSwitch: {
      findMany: async ({ where }: { where: { key: { in: string[] }; paused?: boolean } }) =>
        [...switches.values()].filter((s) => where.key.in.includes(s.key as string) && (where.paused === undefined || s.paused === where.paused)),
      upsert: async ({ where, create, update }: { where: { key: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const row = { ...(switches.get(where.key) ?? { ...create, createdAt: new Date() }), ...update, updatedAt: new Date() };
        switches.set(where.key, row);
        return row;
      }
    },
    agentDecision: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const row = { ...data, id: decisions.length + 1, createdAt: new Date() }; decisions.push(row); return row; },
      count: async ({ where }: { where: Record<string, unknown> }) => decisions.filter((d) => matches(d, where)).length,
      findMany: async ({ where }: { where: Record<string, unknown> }) => decisions.filter((d) => matches(d, where)).reverse()
    }
  };
  const service = new AgentControlsService(prisma as unknown as PrismaService);
  return Object.assign(service, { decisions, switches });
}

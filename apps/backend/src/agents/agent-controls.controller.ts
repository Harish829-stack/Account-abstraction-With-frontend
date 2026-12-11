import { BadRequestException, Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { parseAddress, parseChainId, parseOptionalString, parseAgentAddress } from "../common/validation";
import { AgentControlsService, PLATFORM_KEY, accountKey } from "./agent-controls.service";

type AuthedRequest = { auth?: { sub?: string } };
const parseBool = (value: unknown, field: string) => {
  if (typeof value !== "boolean") throw new BadRequestException(`${field} must be true or false`);
  return value;
};
const DECISION_EVENTS = new Set(["AUTO_EXECUTE", "CONFIRM_REQUIRED", "CONFIRMED", "CANCELLED", "SIMULATION_FAILED", "REFUSED", "PROPOSAL_CREATED"]);

/**
 * Kill switches and the decision log.
 *  - POST /admin/agents/kill-switch            platform-wide stop (administrators; the guard enforces /admin)
 *  - GET/POST /agents/:smartAccount/pause      the owner stops/resumes all their assistants instantly (no gas)
 *  - GET /agents/:smartAccount/decisions       the owner's audit trail
 *  - POST /agents/internal/:smartAccount/:agentAddress/decisions   agent services report their decisions
 */
@Controller()
export class AgentControlsController {
  constructor(private readonly controls: AgentControlsService) {}

  @Get("admin/agents/kill-switch")
  async platformStatus() {
    return (await this.controls.status(0, "0x0000000000000000000000000000000000000000")).platform;
  }

  @Post("admin/agents/kill-switch")
  setPlatform(@Body() body: Record<string, unknown>, @Req() req: AuthedRequest) {
    return this.controls.setPause(PLATFORM_KEY, parseBool(body.paused, "paused"), parseOptionalString(body.reason, "reason", 300) || null, "admin", req.auth?.sub ?? null);
  }

  @Get("agents/:smartAccount/pause")
  status(@Param("smartAccount") smartAccount: string, @Query("chainId") chainId: string) {
    return this.controls.status(parseChainId(chainId), parseAddress(smartAccount, "smartAccount"));
  }

  @Post("agents/:smartAccount/pause")
  async setAccount(@Param("smartAccount") smartAccount: string, @Body() body: Record<string, unknown>, @Req() req: AuthedRequest) {
    const chainId = parseChainId(body.chainId);
    const account = parseAddress(smartAccount, "smartAccount");
    const paused = parseBool(body.paused, "paused");
    const result = await this.controls.setPause(accountKey(chainId, account), paused, parseOptionalString(body.reason, "reason", 300) || null, "owner", req.auth?.sub ?? null);
    await this.controls.record({ chainId, smartAccount: account, actor: "signer", event: paused ? "OWNER_PAUSED" : "OWNER_RESUMED" });
    return result;
  }

  @Get("agents/:smartAccount/decisions")
  async decisions(@Param("smartAccount") smartAccount: string, @Query("chainId") chainId: string, @Query("limit") limit?: string) {
    const rows = await this.controls.recentDecisions(parseChainId(chainId), parseAddress(smartAccount, "smartAccount"), Number(limit) || 50);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  @Post("agents/internal/:smartAccount/:agentAddress/decisions")
  async report(@Param("smartAccount") smartAccount: string, @Param("agentAddress") agentAddress: string, @Body() body: Record<string, unknown>) {
    const event = String(body.event || "");
    if (!DECISION_EVENTS.has(event)) throw new BadRequestException(`event must be one of ${[...DECISION_EVENTS].join(", ")}`);
    const actor = body.actor === "financial-agent" ? "financial-agent" : "chatbot";
    const hex32 = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) ? v : null);
    const details = body.details && typeof body.details === "object" && JSON.stringify(body.details).length <= 4000 ? body.details as Prisma.InputJsonValue : undefined;
    await this.controls.record({
      chainId: parseChainId(body.chainId), smartAccount: parseAddress(smartAccount, "smartAccount"), agentAddress: parseAgentAddress(agentAddress, "agentAddress"),
      actor, event, reason: parseOptionalString(body.reason, "reason", 300) || null, userOpHash: hex32(body.userOpHash),
      callDataHash: hex32(body.callDataHash), model: parseOptionalString(body.model, "model", 100) || null, promptHash: hex32(body.promptHash), details
    });
    return { recorded: true };
  }
}

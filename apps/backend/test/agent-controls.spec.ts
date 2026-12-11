import { BadRequestException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { AgentSigningService } from "../src/agents/agent-signing.service";
import { AgentsPausedException, PLATFORM_KEY, accountKey } from "../src/agents/agent-controls.service";
import type { AgentsRepository } from "../src/agents/agents.repository";
import type { AuthRepository } from "../src/auth/auth.repository";
import type { AgentKeysService } from "../src/agents/agent-keys.service";
import { memoryControls } from "./helpers/memory-controls";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const AGENT = "0x00000000000000000000000000000000000000b2";
const CHAIN = 84532;

function signerWith(controls: ReturnType<typeof memoryControls>, outcome: () => Promise<{ signature: string; userOpHash: string }>) {
  const service = new AgentSigningService({} as AgentsRepository, {} as AuthRepository, {} as AgentKeysService, controls);
  (service as unknown as { signChecked: unknown }).signChecked = jest.fn(outcome);
  return service;
}
const allow = async () => ({ signature: "0xsig", userOpHash: `0x${"11".repeat(32)}` });
const deny = async () => { throw new ForbiddenException("Signing request is outside the agent's permitted actions"); };

describe("agent kill switches and decision log", () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });

  it("logs allowed signatures with the userOpHash and the calldata hash", async () => {
    const controls = memoryControls();
    await expect(signerWith(controls, allow).sign(ACCOUNT, AGENT, CHAIN, { callData: "0x1234" })).resolves.toEqual({ signature: "0xsig" });
    expect(controls.decisions).toHaveLength(1);
    expect(controls.decisions[0]).toMatchObject({ event: "SIGN_ALLOWED", actor: "signer", userOpHash: `0x${"11".repeat(32)}`, smartAccount: ACCOUNT });
    expect(controls.decisions[0].callDataHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("the platform switch and the account switch stop signing before any check runs", async () => {
    const controls = memoryControls();
    const signer = signerWith(controls, allow);
    await controls.setPause(accountKey(CHAIN, ACCOUNT), true, "owner stop", "owner", ACCOUNT);
    await expect(signer.sign(ACCOUNT, AGENT, CHAIN, {})).rejects.toBeInstanceOf(AgentsPausedException);
    await expect(signer.sign("0x00000000000000000000000000000000000000c3", AGENT, CHAIN, {})).resolves.toBeDefined();
    await controls.setPause(accountKey(CHAIN, ACCOUNT), false, null, "owner", ACCOUNT);
    await controls.setPause(PLATFORM_KEY, true, "incident", "admin", "0xadmin");
    await expect(signer.sign("0x00000000000000000000000000000000000000c3", AGENT, CHAIN, {})).rejects.toMatchObject({ response: { code: "AGENTS_PAUSED_PLATFORM" } });
    expect((await controls.status(CHAIN, ACCOUNT)).platform).toMatchObject({ paused: true, reason: "incident", source: "admin" });
  });

  it("AGENT_SIGNING_DISABLED=true is a hard stop without the database", async () => {
    process.env.AGENT_SIGNING_DISABLED = "true";
    await expect(signerWith(memoryControls(), allow).sign(ACCOUNT, AGENT, CHAIN, {})).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("repeated policy denials pause the account automatically", async () => {
    process.env.AGENT_ANOMALY_MAX_DENIALS = "3";
    const controls = memoryControls();
    const signer = signerWith(controls, deny);
    for (let i = 0; i < 3; i++) await expect(signer.sign(ACCOUNT, AGENT, CHAIN, {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(controls.decisions.filter((d) => d.event === "SIGN_DENIED")).toHaveLength(3);
    expect(controls.decisions.some((d) => d.event === "AUTO_PAUSED")).toBe(true);
    // Even a valid request is now refused until the owner resumes.
    await expect(signerWith(controls, allow).sign(ACCOUNT, AGENT, CHAIN, {})).rejects.toBeInstanceOf(AgentsPausedException);
    expect((await controls.status(CHAIN, ACCOUNT)).account).toMatchObject({ paused: true, source: "auto" });
  });

  it("input errors are logged as denials too, pauses themselves are not", async () => {
    const controls = memoryControls();
    await expect(signerWith(controls, async () => { throw new BadRequestException("Invalid packed UserOperation"); }).sign(ACCOUNT, AGENT, CHAIN, {})).rejects.toBeInstanceOf(BadRequestException);
    await controls.setPause(accountKey(CHAIN, ACCOUNT), true, null, "owner", null);
    await expect(signerWith(controls, allow).sign(ACCOUNT, AGENT, CHAIN, {})).rejects.toBeInstanceOf(AgentsPausedException);
    expect(controls.decisions.map((d) => d.event)).toEqual(["SIGN_DENIED"]);
  });

  it("signature volume above AGENT_MAX_SIGNATURES_PER_HOUR pauses the account", async () => {
    process.env.AGENT_MAX_SIGNATURES_PER_HOUR = "2";
    const controls = memoryControls();
    for (let i = 0; i < 2; i++) await controls.record({ chainId: CHAIN, smartAccount: ACCOUNT, actor: "signer", event: "SIGN_ALLOWED" });
    expect(await controls.checkAnomalies(CHAIN, ACCOUNT)).toMatch(/2 agent signatures/);
    await expect(controls.assertActive(CHAIN, ACCOUNT)).rejects.toBeInstanceOf(AgentsPausedException);
  });
});

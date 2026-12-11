import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, Optional, ServiceUnavailableException } from "@nestjs/common";
import { EventBus } from "../events/event-bus";
import type { Prisma, SessionKey, SmartAccount } from "@prisma/client";
import { AgentsRepository } from "./agents.repository";
import { AgentKeysService } from "./agent-keys.service";
import { jsonRpcCall } from "../common/json-rpc";
import {
  SMART_SESSIONS_VALIDATOR,
  assertCanonicalContracts,
  isPermissionEnabled,
  readSmartSessionRecord,
  requireEnabled,
  ss,
  type SmartSessionRecord
} from "./smart-sessions";
import type {
  AgentResponse,
  AuthorizeAgentInput,
  CreateAgentInput,
  InternalAgentResponse,
  RevokeAgentInput,
  SyncAgentsInput
} from "./agents.types";

@Injectable()
export class AgentsService {
  constructor(
    private readonly agentsRepository: AgentsRepository,
    private readonly keys: AgentKeysService,
    @Optional() @Inject(EventBus) private readonly bus?: EventBus
  ) {}

  /** Tell the owner's open wallets that this account's agents changed, so they re-read instead of polling. */
  private announce(account: SmartAccount, scopes: string[] = ["agents"]): void {
    void this.bus?.publish({ type: "account.updated", chainId: account.chainId, account: account.address, owner: account.ownerEoa, scopes, source: "agents" }).catch(() => undefined);
  }

  /**
   * Agent names are what the owner sees in the picker, so they must be readable and unique among the account's
   * active agents (case-insensitive). No name given: "<Scope> Assistant", numbered when that is taken.
   */
  private async resolveAgentName(smartAccountId: number, requested: string | undefined, scope: string, groupId?: string): Promise<string> {
    // eslint-disable-next-line no-control-regex
    const clean = (requested ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    if (clean && (clean.length < 2 || clean.length > 40)) throw new BadRequestException("Assistant name must be 2-40 characters");
    const existing = await this.agentsRepository.listAgents(smartAccountId);
    const taken = new Set(existing
      // Members of the same group deliberately share one name.
      .filter((a) => !a.revoked && a.status !== "revoked" && a.status !== "expired" && a.name && !(groupId && a.groupId === groupId))
      .map((a) => a.name!.toLowerCase()));
    if (clean) {
      if (taken.has(clean.toLowerCase())) throw new ConflictException(`You already have an assistant named "${clean}". Choose a different name.`);
      return clean;
    }
    const label = { native: "ETH Transfer", erc20: "USDC", uniswap: "Uniswap" }[scope] ?? "Custom";
    const base = `${label} Assistant`;
    for (let n = 1; n < 100; n++) {
      const candidate = n === 1 ? base : `${base} ${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    throw new ConflictException("Too many assistants with this scope. Remove one first.");
  }

  /**
   * New agents are Smart Sessions agents: the backend generates the key, compiles the scope into an
   * on-chain session (allowlist + limits) and returns the call the owner must execute to enable it.
   */
  async createAgent(input: Omit<CreateAgentInput, "agentAddress" | "privateKey">): Promise<AgentResponse> {
    const chain = await this.agentsRepository.findChainWithContracts(input.chainId);
    if (!chain) throw new NotFoundException(`Chain ${input.chainId} not found`);
    if (!chain.rpcUrl || !chain.isActive || chain.viewOnly) throw new ServiceUnavailableException("Chain is not available for agents");
    if (!["native", "erc20", "uniswap"].includes(input.scope)) throw new BadRequestException("scope must be native, erc20 or uniswap");
    if (!input.maxAmount) throw new BadRequestException("maxAmount is required");
    const now = Math.floor(Date.now() / 1000);
    if (!input.validUntil || input.validUntil <= now) throw new BadRequestException("validUntil must be in the future");
    const account = await this.requireOrCreateAccount(input.smartAccountAddress, input.chainId, input.ownerEoa);
    const name = await this.resolveAgentName(account.id, input.name, input.scope, input.groupId);
    const generated = await this.keys.createKey(input.smartAccountAddress, input.chainId);
    const contracts = Object.fromEntries(chain.contracts.map((c) => [c.key, c.address]));
    // Uniswap: the session's allowed call shape depends on the router (project mock vs Uniswap V3 SwapRouter02).
    let routerKind: "v2-mock" | "v3" | undefined;
    if (input.scope === "uniswap" && contracts.uniswapRouter) {
      try {
        routerKind = await ss.detectRouterKind(async (tx) => (await jsonRpcCall<string>(chain.rpcUrl!, "eth_call", [tx, "latest"])) ?? "0x",
          contracts.uniswapRouter);
      } catch (error) {
        throw new ServiceUnavailableException(error instanceof Error ? error.message : "Swap router is not recognised");
      }
    }
    let compiled: ss.CompiledScopeSession;
    try {
      compiled = ss.compileScopeSession({
        scope: input.scope as ss.AgentScope,
        account: input.smartAccountAddress,
        agent: generated.agentAddress,
        salt: ss.randomSalt(),
        maxAmount: input.maxAmount,
        budget: input.budget,
        maxUses: input.maxUses,
        validAfter: input.validAfter || 0,
        validUntil: input.validUntil,
        recipients: input.recipients,
        routerKind,
        contracts
      });
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : "Invalid agent permissions");
    }
    await assertCanonicalContracts(chain.rpcUrl, compiled.session);
    const record: SmartSessionRecord = {
      validatorType: SMART_SESSIONS_VALIDATOR,
      permissionId: compiled.permissionId,
      session: compiled.session,
      summary: compiled.summary,
      recipients: input.recipients
    };
    const agent = await this.agentsRepository.upsertAgent({
      ...input,
      name,
      agentAddress: generated.agentAddress,
      privateKey: generated.encryptedKey,
      target: ss.ADDRESSES.SMART_SESSIONS,
      maxValueWei: compiled.summary.nativeBudget,
      validAfter: compiled.summary.validAfter,
      validUntil: compiled.summary.validUntil
    }, account.id, record as unknown as Prisma.InputJsonValue);
    this.announce(account);
    return this.serialize(agent);
  }

  async authorizeAgent(input: AuthorizeAgentInput): Promise<AgentResponse> {
    const account = await this.requireAccount(input.smartAccountAddress, input.chainId);
    const existing = await this.agentsRepository.findAgent(account.id, input.agentAddress);
    if (!existing) throw new NotFoundException("Agent not found");
    const record = readSmartSessionRecord(existing.rawPermissions);
    // Nexus 1.3.3: only SmartSessions agents exist. Anything else (retired SessionKeyValidator rows,
    // tampered rows) can never be authorized.
    if (!record) throw new BadRequestException("Stored agent session failed its integrity check");
    // Never trust the client: the session must be enabled on-chain for this exact permissionId.
    const chain = await this.agentsRepository.findChain(input.chainId);
    if (!chain?.rpcUrl) throw new ServiceUnavailableException("Chain is not available for agents");
    if (existing.revoked || !existing.privateKey) throw new BadRequestException("Revoked agents cannot be re-authorized; create a new one");
    requireEnabled(await isPermissionEnabled(chain.rpcUrl, record.permissionId, input.smartAccountAddress));
    const agent = await this.agentsRepository.activateSmartSessionAgent(account.id, input.agentAddress, input.txHashInstall);
    this.announce(account);
    return this.serialize(agent);
  }

  async revokeAgent(input: RevokeAgentInput): Promise<AgentResponse> {
    const account = await this.requireAccount(input.smartAccountAddress, input.chainId);
    const agent = await this.agentsRepository.revokeAgent(input, account.id);
    this.announce(account);
    return this.serialize(agent);
  }

  async revokeAllAgents(smartAccountAddress: string, chainId: number, txHashRevoke?: string): Promise<AgentResponse[]> {
    const account = await this.requireAccount(smartAccountAddress, chainId);
    await this.agentsRepository.revokeAllAgents(account.id, txHashRevoke);
    this.announce(account);
    const agents = await this.agentsRepository.listAgents(account.id);
    return agents.map((agent) => this.serialize(agent));
  }

  async listAgents(smartAccountAddress: string, chainId: number): Promise<AgentResponse[]> {
    const account = await this.requireAccount(smartAccountAddress, chainId);
    const agents = await this.agentsRepository.listAgents(account.id);
    return agents.map((agent) => this.serialize(agent));
  }

  async syncAgents(input: SyncAgentsInput): Promise<AgentResponse[]> {
    const account = await this.requireAccount(input.smartAccountAddress, input.chainId);
    // moduleInstalled / activeAgentAddresses come from the retired SessionKeyValidator view and are ignored.
    const agents = await this.agentsRepository.reconcileAgentsWithChain(account.id);
    this.announce(account);
    return agents.map((agent) => this.serialize(agent));
  }

  async getInternalAgent(
    smartAccountAddress: string,
    chainId: number,
    agentAddress: string
  ): Promise<InternalAgentResponse> {
    const account = await this.requireAccount(smartAccountAddress, chainId);
    const agent = await this.agentsRepository.findAgent(account.id, agentAddress);
    if (!agent) throw new NotFoundException("Agent not found");
    return this.serialize(agent);
  }


  private async requireAccount(address: string, chainId: number): Promise<SmartAccount> {
    const account = await this.agentsRepository.findSmartAccount(address, chainId);
    if (!account) throw new NotFoundException("Smart account not found");
    return account;
  }

  private async requireOrCreateAccount(address: string, chainId: number, ownerEoa?: string): Promise<SmartAccount> {
    const account = await this.agentsRepository.findSmartAccount(address, chainId);
    if (account) return account;
    if (!ownerEoa) throw new BadRequestException("ownerEoa is required when smart account is not already stored");
    return this.agentsRepository.upsertSmartAccount(address, ownerEoa, chainId);
  }

  private serialize(agent: SessionKey): InternalAgentResponse {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expired = !agent.revoked && agent.validUntil > 0 && agent.validUntil < nowSeconds;
    const status = agent.revoked ? "revoked" : expired ? "expired" : agent.status;
    const record = readSmartSessionRecord(agent.rawPermissions);
    const call = (c: { to: string; value?: bigint; data?: string }) => ({ to: c.to, value: (c.value ?? 0n).toString(), data: c.data ?? "0x" });
    const smart = record ? {
      validatorType: "smart-sessions" as const,
      permissionId: record.permissionId,
      permitsPaymaster: record.session.permitERC4337Paymaster === true,
      enableCall: call(ss.enableSessionsCall([record.session])),
      revokeCall: call(ss.removeSessionCall(record.permissionId)),
      budget: record.summary.budget,
      maxUses: record.summary.maxUses,
      recipients: record.recipients
    } : { validatorType: "smart-sessions" as const };
    // Retired SessionKeyValidator rows (no session record) can never sign: always report them revoked.
    const usable = Boolean(record);
    return {
      ...smart,
      agentAddress: agent.keyAddress,
      name: agent.name || undefined,
      groupId: agent.groupId || undefined,
      scope: agent.scope,
      maxAmount: agent.maxAmount || undefined,
      spentUnits: agent.spentUnits,
      usesCount: agent.usesCount,
      maxValueWei: agent.maxValueWei,
      target: agent.target,
      selector: agent.selector,
      validAfter: agent.validAfter,
      validUntil: agent.validUntil,
      authorized: usable && status === "active",
      status: (usable ? status : "revoked") as InternalAgentResponse["status"],
      revoked: usable ? agent.revoked : true,
      txHashInstall: agent.txHashInstall || undefined,
      txHashRevoke: agent.txHashRevoke || undefined,
      createdAt: agent.createdAt.toISOString(),
      authorizedAt: agent.authorizedAt?.toISOString(),
      revokedAt: agent.revokedAt?.toISOString(),
      updatedAt: agent.updatedAt.toISOString()
    };
  }
}

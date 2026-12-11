import { BadRequestException, ForbiddenException, HttpException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { AbiCoder, Interface, getBytes, keccak256, parseEther, parseUnits } from "ethers";
import { AuthRepository } from "../auth/auth.repository";
import { jsonRpcCall } from "../common/json-rpc";
import { AgentKeysService } from "./agent-keys.service";
import { AgentControlsService, AgentsPausedException } from "./agent-controls.service";
import { AgentsRepository } from "./agents.repository";
import { isPermissionEnabled, readSmartSessionRecord, ss } from "./smart-sessions";

const EXECUTE = new Interface(["function execute(bytes32 mode,bytes executionCalldata)"]);
const TOKEN = new Interface(["function transfer(address,uint256)", "function approve(address,uint256)"]);
const DEPOSIT = new Interface(["function deposit(uint256)"]);
const SWAP = new Interface(["function swapExactETHForTokens(uint256,address[],address,uint256)"]);
const SWAP_V3 = new Interface(["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96))"]);
const ENTRY_POINT = new Interface([
  "function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)) view returns (bytes32)"
]);

type Call = { target: string; value: bigint; data: string };

/** Decodes ERC-7579 execute() single/batch calldata (default exec type only). Throws on anything else. */
export function decodeExecution(callData: string): Call[] {
  const [mode, execution] = EXECUTE.decodeFunctionData("execute", callData);
  if (mode === `0x${"00".repeat(32)}`) {
    if (getBytes(execution).length < 52) throw new Error("Invalid execution");
    return [{ target: `0x${execution.slice(2, 42)}`, value: BigInt(`0x${execution.slice(42, 106)}`), data: `0x${execution.slice(106)}` }];
  }
  if (mode === `0x01${"00".repeat(31)}`) {
    const [decoded] = AbiCoder.defaultAbiCoder().decode(["tuple(address target,uint256 value,bytes callData)[]"], execution);
    return Array.from(decoded, (call: { target: string; value: bigint; callData: string }) => ({
      target: call.target, value: call.value, data: call.callData
    }));
  }
  throw new Error("Unsupported execution mode");
}

/**
 * What an agent operation spends against its session budget, in the scope's smallest unit: ETH sent (native, Uniswap)
 * or USDC moved (a transfer, or an Aave supply whose approve and deposit are the same amount). Returns 0n for
 * anything else; it only runs on calldata that already passed assertAgentExecution.
 */
export function computeAgentSpend(callData: string, scope: string, contracts: Record<string, string>): bigint {
  try {
    const calls = decodeExecution(callData);
    const same = (left: string, right?: string) => Boolean(right) && left.toLowerCase() === right?.toLowerCase();
    if (scope === "native" || scope === "uniswap") return calls.reduce((sum, call) => sum + call.value, 0n);
    if (scope === "erc20") {
      if (calls.length === 1 && same(calls[0].target, contracts.usdcToken)) return BigInt(TOKEN.decodeFunctionData("transfer", calls[0].data)[1]);
      if (calls.length === 2) return BigInt(DEPOSIT.decodeFunctionData("deposit", calls[1].data)[0]);
    }
  } catch { /* not a spend we can read */ }
  return 0n;
}

// Independent of the model and chatbot: a signing request must match an enabled tool's exact shape.
export function assertAgentExecution(
  callData: string,
  account: string,
  scope: string,
  maxAmount: string,
  contracts: Record<string, string>,
  recipients: readonly string[] = []
): void {
  try {
    const calls = decodeExecution(callData);
    const same = (left: string, right?: string) => Boolean(right) && left.toLowerCase() === right?.toLowerCase();
    // Recipients the owner granted when enabling the session. ERC-20 transfers need an explicit list: agents created
    // before recipient lists existed (on-chain "any recipient") can no longer transfer, only supply to Aave.
    const granted = (address: string) => recipients.some((r) => same(address, r));
    if (scope === "native" && calls.length === 1) {
      const call = calls[0];
      if (call.data === "0x" && !same(call.target, account) && call.value > 0n && call.value <= parseEther(maxAmount)
        && (recipients.length === 0 || granted(call.target))) return;
    }
    if (scope === "erc20") {
      const limit = parseUnits(maxAmount, 6);
      if (calls.length === 1 && calls[0].value === 0n && same(calls[0].target, contracts.usdcToken)) {
        const [recipient, amount] = TOKEN.decodeFunctionData("transfer", calls[0].data);
        if (!same(recipient, account) && granted(recipient) && amount > 0n && amount <= limit) return;
      }
      if (calls.length === 2 && calls.every((call) => call.value === 0n)
        && same(calls[0].target, contracts.usdcToken) && same(calls[1].target, contracts.aavePool)) {
        const [spender, approved] = TOKEN.decodeFunctionData("approve", calls[0].data);
        const [deposited] = DEPOSIT.decodeFunctionData("deposit", calls[1].data);
        if (same(spender, contracts.aavePool) && approved === deposited && deposited > 0n && deposited <= limit) return;
      }
    }
    if (scope === "uniswap" && calls.length === 1 && same(calls[0].target, contracts.uniswapRouter)
      && calls[0].data.slice(0, 10).toLowerCase() === SWAP_V3.getFunction("exactInputSingle")!.selector) {
      // Uniswap V3 SwapRouter02: ETH in (wrapped by the router, so amountIn must equal the ETH sent), USDC out to the account.
      const [p] = SWAP_V3.decodeFunctionData("exactInputSingle", calls[0].data);
      if (calls[0].value > 0n && calls[0].value <= parseEther(maxAmount) && p.amountIn === calls[0].value
        && same(p.tokenIn, contracts.wethToken) && same(p.tokenOut, contracts.usdcToken) && same(p.recipient, account)
        && p.amountOutMinimum > 0n && p.sqrtPriceLimitX96 === 0n) return;
    }
    if (scope === "uniswap" && calls.length === 1 && same(calls[0].target, contracts.uniswapRouter)
      && calls[0].data.slice(0, 10).toLowerCase() === SWAP.getFunction("swapExactETHForTokens")!.selector) {
      const [amountOutMin, path, recipient, deadline] = SWAP.decodeFunctionData("swapExactETHForTokens", calls[0].data);
      // amountOutMin = 0 accepts any price (sandwich / MEV loss): a swap must carry a real minimum output.
      if (amountOutMin > 0n && calls[0].value > 0n && calls[0].value <= parseEther(maxAmount) && same(recipient, account)
        && path.length === 2 && same(path[0], contracts.wethToken) && same(path[1], contracts.usdcToken)
        && deadline > BigInt(Math.floor(Date.now() / 1000))) return;
    }
  } catch { /* Malformed calldata is rejected using the same public policy error. */ }
  throw new ForbiddenException("Signing request is outside the agent's permitted actions");
}

const u128 = (hex: string, half: 0 | 1) => BigInt(`0x${hex.slice(2 + half * 32, 34 + half * 32) || "0"}`);
const MAX_GAS_LIMIT = 10_000_000n;

function envBigInt(names: string[], fallback: bigint): bigint {
  for (const name of names) {
    const raw = process.env[name];
    if (!raw) continue;
    try {
      const value = BigInt(raw);
      if (value >= 0n) return value;
    } catch { /* ignore malformed values */ }
  }
  return fallback;
}

/**
 * The agent pays gas from the user's account (or through a paymaster). Without bounds a compromised caller could
 * have the agent sign an operation with an absurd fee and drain the account's ETH to the bundler, or route it through
 * an arbitrary paymaster. Every gas field is therefore capped, and only known paymasters are accepted.
 */
export function assertAgentGas(input: Record<string, unknown>, chainId: number, chainPaymaster?: string): void {
  const gasLimits = String(input.accountGasLimits);
  const fees = String(input.gasFees);
  const verificationGas = u128(gasLimits, 0);
  const callGas = u128(gasLimits, 1);
  const maxPriorityFee = u128(fees, 0);
  const maxFee = u128(fees, 1);
  const preVerificationGas = BigInt(String(input.preVerificationGas));
  const paymasterAndData = String(input.paymasterAndData).toLowerCase();
  let pmVerification = 0n;
  let pmPostOp = 0n;
  if (paymasterAndData !== "0x") {
    if (paymasterAndData.length < 2 + 52 * 2) throw new BadRequestException("Invalid paymasterAndData");
    const paymaster = `0x${paymasterAndData.slice(2, 42)}`;
    const allowed = new Set([chainPaymaster, ...(process.env[`CHAIN_${chainId}_AGENT_ALLOWED_PAYMASTERS`] ?? process.env.AGENT_ALLOWED_PAYMASTERS ?? "").split(","),
      ...(process.env[`CHAIN_${chainId}_PAYMASTER_ALLOWED_ADDRESSES`] ?? process.env.PAYMASTER_ALLOWED_ADDRESSES ?? "").split(",")]
      .filter((value): value is string => Boolean(value && /^0x[0-9a-fA-F]{40}$/.test(value.trim()))).map((value) => value.trim().toLowerCase()));
    if (!allowed.has(paymaster)) throw new ForbiddenException("Agent operations may only use an approved paymaster");
    pmVerification = BigInt(`0x${paymasterAndData.slice(42, 74)}`);
    pmPostOp = BigInt(`0x${paymasterAndData.slice(74, 106)}`);
  }
  if ([verificationGas, callGas, preVerificationGas, pmVerification, pmPostOp].some((gas) => gas > MAX_GAS_LIMIT)) {
    throw new ForbiddenException("Agent operation gas limit is too high");
  }
  if (maxPriorityFee > maxFee) throw new BadRequestException("maxPriorityFeePerGas exceeds maxFeePerGas");
  const maxFeeCap = envBigInt([`CHAIN_${chainId}_AGENT_MAX_FEE_PER_GAS_WEI`, "AGENT_MAX_FEE_PER_GAS_WEI"], 500_000_000_000n);
  if (maxFee > maxFeeCap) throw new ForbiddenException("Agent operation fee per gas is above the allowed maximum");
  const costCap = envBigInt([`CHAIN_${chainId}_AGENT_MAX_GAS_COST_WEI`, "AGENT_MAX_GAS_COST_WEI"], 50_000_000_000_000_000n);
  const cost = (verificationGas + callGas + preVerificationGas + pmVerification + pmPostOp) * maxFee;
  if (cost > costCap) throw new ForbiddenException("Agent operation worst-case gas cost is above the allowed maximum");
}

@Injectable()
export class AgentSigningService {
  constructor(
    private readonly agents: AgentsRepository,
    private readonly repository: AuthRepository,
    private readonly keys: AgentKeysService,
    private readonly controls: AgentControlsService
  ) {}

  /**
   * Kill switches first, then every policy check; each allow/deny is written to the decision log, and repeated
   * denials or unusual signing volume pause the account's agents automatically.
   */
  async sign(accountAddress: string, agentAddress: string, chainId: number, input: Record<string, unknown>) {
    await this.controls.assertActive(chainId, accountAddress);
    const callDataHash = typeof input.callData === "string" && /^0x([0-9a-fA-F]{2})*$/.test(input.callData) ? keccak256(input.callData) : null;
    const base = { chainId, smartAccount: accountAddress, agentAddress, actor: "signer" as const, callDataHash };
    try {
      const { signature, userOpHash } = await this.signChecked(accountAddress, agentAddress, chainId, input);
      await this.controls.record({ ...base, event: "SIGN_ALLOWED", userOpHash });
      return { signature };
    } catch (error) {
      if (error instanceof HttpException && !(error instanceof AgentsPausedException) && [400, 403].includes(error.getStatus())) {
        await this.controls.record({ ...base, event: "SIGN_DENIED", reason: error.message.slice(0, 300) });
        await this.controls.checkAnomalies(chainId, accountAddress);
      }
      throw error;
    }
  }

  private async signChecked(accountAddress: string, agentAddress: string, chainId: number, input: Record<string, unknown>) {
    const account = await this.agents.findSmartAccount(accountAddress, chainId);
    const agent = account && await this.agents.findAgent(account.id, agentAddress);
    const now = Math.floor(Date.now() / 1000);
    if (!agent || agent.revoked || agent.status !== "active" || !agent.privateKey
      || agent.validAfter > now || (agent.validUntil !== 0 && agent.validUntil <= now)) {
      throw new ForbiddenException("An active agent is required for signing");
    }
    const chain = await this.repository.findChain(chainId);
    // Nexus 1.3.3: every agent is a SmartSessions session. Rows without a valid session record
    // (retired SessionKeyValidator agents, or tampered rows) can never sign.
    const session = readSmartSessionRecord(agent.rawPermissions);
    if (!session) throw new ForbiddenException("Stored agent session failed its integrity check");
    const validator = ss.ADDRESSES.SMART_SESSIONS;
    const entryPoint = ss.NEXUS.ENTRY_POINT_V07;
    if (!chain?.rpcUrl || !chain.isActive || chain.viewOnly) {
      throw new ServiceUnavailableException("Signing chain is not configured");
    }
    if (typeof input.sender !== "string" || input.sender.toLowerCase() !== accountAddress.toLowerCase() || input.initCode !== "0x") {
      throw new BadRequestException("Signing requires the deployed smart account");
    }
    const fields = ["callData", "accountGasLimits", "gasFees", "paymasterAndData"];
    if (fields.some((field) => typeof input[field] !== "string" || !/^0x[0-9a-fA-F]*$/.test(String(input[field])))) {
      throw new BadRequestException("Invalid packed UserOperation");
    }
    if (["nonce", "preVerificationGas"].some((field) => typeof input[field] !== "string"
      || !/^0x[0-9a-fA-F]{1,64}$/.test(String(input[field])))
      || fields.some((field) => String(input[field]).length % 2 !== 0)) {
      throw new BadRequestException("Invalid UserOperation quantities or bytes");
    }
    if (String(input.accountGasLimits).length !== 66 || String(input.gasFees).length !== 66
      || (BigInt(String(input.nonce) || "0") >> 64n) !== BigInt(validator)) {
      throw new BadRequestException("Invalid agent nonce or gas packing");
    }
    const contracts = Object.fromEntries(chain.contracts.map((contract) => [contract.key, contract.address]));
    assertAgentGas(input, chainId, contracts.paymaster);
    assertAgentExecution(String(input.callData), accountAddress, agent.scope, agent.maxAmount || "0", contracts,
      session.summary.recipients ?? session.recipients ?? []);
    // Mirror of the on-chain allowlist: fail here with a clear reason instead of an AA23 revert.
    const problems = ss.checkCallsAgainstSession(session.session,
      decodeExecution(String(input.callData)).map((c) => ({ to: c.target, value: c.value, data: c.data })), accountAddress);
    if (problems.length > 0) throw new ForbiddenException("Signing request is outside the agent's permitted actions");
    const rpcChain = await jsonRpcCall<string>(chain.rpcUrl, "eth_chainId", []);
    if (!rpcChain || BigInt(rpcChain) !== BigInt(chainId)) throw new ServiceUnavailableException("Signing RPC chain mismatch");
    if (!await isPermissionEnabled(chain.rpcUrl, session.permissionId, accountAddress)) {
      throw new ForbiddenException("Agent is not active on-chain");
    }
    // Unusual volume (AGENT_MAX_SIGNATURES_PER_HOUR) pauses the account before this signature is produced.
    const paused = await this.controls.checkAnomalies(chainId, accountAddress);
    if (paused) throw new AgentsPausedException("account", paused);
    const hash = await this.userOpHash(chain.rpcUrl, entryPoint, input);
    // Local AES, KMS envelope or KMS-held key (AGENT_KEY_PROVIDER); the private key never reaches this code for KMS signing.
    const wallet = await this.keys.signerFor(agent.privateKey, accountAddress, chainId, agentAddress);
    // SmartSessions' OwnableValidator verifies a raw ECDSA signature over the userOpHash (no EIP-191 prefix).
    const signature = ss.encodeUseSignature(session.permissionId, await ss.signUserOpHashForSession(hash, wallet));
    // Best effort: the signature is already issued, and usage settles later from the operation's confirmed event.
    try {
      await this.agents.recordPendingSpend(agent.id, hash, computeAgentSpend(String(input.callData), agent.scope, contracts));
    } catch { /* usage tracking must never block a valid signature */ }
    return { signature, userOpHash: hash };
  }

  private async userOpHash(rpcUrl: string, entryPoint: string, input: Record<string, unknown>): Promise<string> {
    const packed = { ...input, signature: "0x" };
    const result = await jsonRpcCall<string>(rpcUrl, "eth_call", [{
      to: entryPoint, data: ENTRY_POINT.encodeFunctionData("getUserOpHash", [packed])
    }, "latest"]);
    const [hash] = ENTRY_POINT.decodeFunctionResult("getUserOpHash", result || "0x");
    return hash;
  }
}

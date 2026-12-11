import * as ss from "@aa/smart-sessions";
import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { Interface, getAddress } from "ethers";
import type { AuthSession } from "../auth/auth.service";
import { jsonRpcCall } from "../common/json-rpc";
import { RpcError, getRpcGateway, sanitizeRpcMessage } from "../common/rpc";
import { AaProxyRepository } from "./aa-proxy.repository";
import { loadProxyConfig, type ChainPaymasterConfig, type ProxyConfig } from "./proxy.config";
import {
  JsonRpcError,
  OwnershipCache,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_SPONSORSHIP_DENIED,
  RPC_UNAUTHORIZED,
  RPC_UPSTREAM_UNAVAILABLE
} from "./proxy-guards";
import { checkOperation } from "./sponsor-policy";
import { SponsorshipRepository } from "./sponsorship.repository";
import { DEFAULT_LIMITS, UserOpValidationError, parseUserOperation, userOperationHashV07, type UserOperationV07 } from "./userop";

type Phase = "stub" | "final";
const ERC20 = new Interface([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)"
]);
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const hex = (value: bigint) => `0x${value.toString(16)}`;

interface ParsedRequest {
  op: UserOperationV07;
  entryPoint: string;
  context: Record<string, unknown> | null;
}

interface UpstreamFields {
  paymaster: string;
  paymasterData: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit?: string;
  isFinal?: boolean;
}

export interface PaymasterStubResult {
  paymaster: string;
  paymasterData: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit: string;
  isFinal?: boolean;
  sponsor?: { name: string };
}

/**
 * ERC-7677 paymaster web service, run as the backend proxy the ERC recommends: wallets and agents talk to us, we hold
 * the provider key, decide the sponsorship policy server-side, and only then ask the upstream paymaster to sign.
 *
 * Modes:
 *  - "sponsor": gas paid by us through an upstream ERC-7677 provider (Pimlico, Alchemy, ...). Policy + daily budgets.
 *  - "erc20":   the user pays gas in an accepted ERC-20 through our own MultiTokenPaymaster. Its paymasterData is
 *               just the token address (no signature), so the stub is final (isFinal: true).
 */
@Injectable()
export class PaymasterService {
  private readonly logger = new Logger(PaymasterService.name);
  private readonly config: ProxyConfig = loadProxyConfig();

  constructor(
    private readonly repository: AaProxyRepository,
    private readonly sponsorships: SponsorshipRepository,
    private readonly owners: OwnershipCache
  ) {}

  async handle(session: AuthSession, chainId: number, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "pm_getPaymasterStubData":
        return this.paymasterFields(session, chainId, params, "stub");
      case "pm_getPaymasterData":
        return this.paymasterFields(session, chainId, params, "final");
      case "pm_getAcceptedPaymentTokens":
        return this.acceptedTokens(chainId);
      default:
        throw new JsonRpcError(RPC_METHOD_NOT_FOUND, `Method ${method.slice(0, 64)} is not supported`);
    }
  }

  private async acceptedTokens(chainId: number) {
    const cfg = await this.chainConfig(chainId);
    return { acceptedTokens: cfg.erc20Paymaster ? [...cfg.erc20Tokens].map((address) => ({ address })) : [] };
  }

  private async paymasterFields(session: AuthSession, chainId: number, params: unknown, phase: Phase): Promise<unknown> {
    const request = this.parseParams(params, chainId, phase);
    await this.requireOwner(session, request.op.sender, chainId);
    const cfg = await this.chainConfig(chainId);

    const token = request.context?.token;
    if (token !== undefined && token !== null) {
      return this.erc20Fields(cfg, request.op, token, phase, chainId);
    }
    if (!cfg.sponsorUrl) {
      throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, "Gas sponsorship is not available on this network", {
        reason: "not_configured",
        acceptedTokens: cfg.erc20Paymaster ? [...cfg.erc20Tokens] : []
      });
    }
    return this.sponsoredFields(session, cfg, request, phase, chainId);
  }

  // ── ERC-20 mode (our MultiTokenPaymaster) ─────────────────────────────────

  private async erc20Fields(cfg: ChainPaymasterConfig, op: UserOperationV07, token: unknown, phase: Phase, chainId: number) {
    if (!cfg.erc20Paymaster) throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, "Paying gas in tokens is not available on this network", { reason: "not_configured" });
    if (typeof token !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(token) || !cfg.erc20Tokens.has(getAddress(token))) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "This token is not accepted for gas", { acceptedTokens: [...cfg.erc20Tokens] });
    }
    const tokenAddress = getAddress(token);
    if (phase === "stub") await this.requireTokenReady(chainId, op.sender, tokenAddress, cfg.erc20Paymaster);
    // MultiTokenPaymaster reads the token from paymasterAndData[52:72], i.e. paymasterData = the 20-byte address.
    const fields = { paymaster: cfg.erc20Paymaster, paymasterData: tokenAddress.toLowerCase() };
    if (phase === "final") return fields;
    return {
      ...fields,
      paymasterVerificationGasLimit: hex(cfg.erc20VerificationGas),
      paymasterPostOpGasLimit: hex(cfg.erc20PostOpGas),
      isFinal: true
    } satisfies PaymasterStubResult;
  }

  /** Fails early (ERC-7677 asks services to reject at stub time) when the account cannot possibly pay. */
  private async requireTokenReady(chainId: number, sender: string, token: string, paymaster: string): Promise<void> {
    const chain = await this.repository.findChain(chainId);
    if (!chain?.rpcUrl) return;
    try {
      const [allowanceHex, balanceHex] = await Promise.all([
        jsonRpcCall<string>(chain.rpcUrl, "eth_call", [{ to: token, data: ERC20.encodeFunctionData("allowance", [sender, paymaster]) }, "latest"]),
        jsonRpcCall<string>(chain.rpcUrl, "eth_call", [{ to: token, data: ERC20.encodeFunctionData("balanceOf", [sender]) }, "latest"])
      ]);
      if (allowanceHex && BigInt(allowanceHex) === 0n) {
        throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, "Approve the paymaster to spend this token before paying gas with it", { reason: "no_allowance", token, paymaster });
      }
      if (balanceHex && BigInt(balanceHex) === 0n) {
        throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, "The account holds none of this token", { reason: "no_balance", token });
      }
    } catch (error) {
      if (error instanceof JsonRpcError) throw error;
      // Pre-checks are advisory; the bundler's simulation is the real gate. Do not block on an RPC hiccup.
      this.logger.warn(`Token pre-check skipped: ${sanitizeRpcMessage((error as Error).message)}`);
    }
  }

  // ── Sponsored mode (upstream ERC-7677 provider) ───────────────────────────

  private async sponsoredFields(session: AuthSession, cfg: ChainPaymasterConfig, request: ParsedRequest, phase: Phase, chainId: number) {
    const verdict = checkOperation(request.op, cfg.policy, phase);
    if (!verdict.ok) throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, verdict.reason, { reason: "policy" });

    // Never forward client context: the sponsorship policy id (and anything else) is ours to choose.
    const upstreamParams = [this.upstreamOp(request.op), request.entryPoint, hex(BigInt(chainId)), cfg.sponsorContext ?? {}];

    if (phase === "stub") {
      const result = await this.callUpstream(cfg, "pm_getPaymasterStubData", upstreamParams);
      const stub = this.validateUpstream(result, cfg, phase);
      return {
        ...stub,
        // ERC-7677: for v0.7 the stub MUST carry paymasterPostOpGasLimit (the paymaster knows its postOp cost).
        paymasterPostOpGasLimit: stub.paymasterPostOpGasLimit ?? hex(cfg.defaultPostOpGas),
        sponsor: { name: this.config.sponsorName }
      } satisfies PaymasterStubResult;
    }

    // Final: the wallet must have used the paymaster from the stub, otherwise its gas estimate does not apply.
    if (!request.op.paymaster) throw new JsonRpcError(RPC_INVALID_PARAMS, "paymaster fields from pm_getPaymasterStubData must be set on the userOperation");
    if (cfg.allowedSponsorPaymasters && !cfg.allowedSponsorPaymasters.has(getAddress(request.op.paymaster))) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "userOperation names a paymaster this service does not use");
    }
    const reservation = await this.sponsorships.reserve({
      chainId,
      sender: request.op.sender,
      nonce: request.op.nonce,
      mode: "sponsor",
      paymaster: request.op.paymaster,
      maxCostWei: verdict.maxCostWei ?? 0n,
      requestedBy: session.sub
    }, cfg.policy);
    if (!reservation.ok) throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, reservation.reason, { reason: "budget" });

    try {
      const result = await this.callUpstream(cfg, "pm_getPaymasterData", upstreamParams);
      const data = this.validateUpstream(result, cfg, phase);
      if (getAddress(data.paymaster) !== getAddress(request.op.paymaster)) {
        throw new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "Paymaster service answered with a different paymaster than the stub");
      }
      const final = { paymaster: data.paymaster, paymasterData: data.paymasterData };
      if (reservation.id !== undefined) {
        const hash = userOperationHashV07({ ...request.op, ...final }, request.entryPoint, chainId);
        await this.sponsorships.attachHash(reservation.id, hash).catch(() => undefined);
      }
      return final;
    } catch (error) {
      if (reservation.id !== undefined) await this.sponsorships.release(reservation.id).catch(() => undefined);
      throw error;
    }
  }

  private upstreamOp(op: UserOperationV07): Omit<UserOperationV07, "signature"> {
    const rest = { ...op };
    delete rest.signature;
    return rest;
  }

  private async callUpstream(cfg: ChainPaymasterConfig, method: string, params: unknown[]): Promise<unknown> {
    try {
      return await getRpcGateway().call<unknown>(cfg.sponsorUrl!, method, params, { timeoutMs: 10_000, noCache: true });
    } catch (error) {
      if (error instanceof RpcError && error.kind === "deterministic") {
        // The provider's own policy said no (or the op is invalid). Its text is sanitised: it could echo the URL.
        throw new JsonRpcError(RPC_SPONSORSHIP_DENIED, `Paymaster declined: ${sanitizeRpcMessage(error.message, 160)}`, { reason: "upstream" });
      }
      this.logger.warn(`Paymaster upstream ${method} failed: ${error instanceof RpcError ? error.kind : "error"}`);
      throw new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "Paymaster service is unavailable, try again shortly");
    }
  }

  /** Upstream answers are checked like client input: only known fields, valid shapes, an expected paymaster. */
  private validateUpstream(result: unknown, cfg: ChainPaymasterConfig, phase: Phase): UpstreamFields {
    const bad = (why: string) => {
      this.logger.warn(`Rejected paymaster upstream response: ${why}`);
      return new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "Paymaster service returned an invalid response");
    };
    if (!result || typeof result !== "object" || Array.isArray(result)) throw bad("not an object");
    const r = result as Record<string, unknown>;
    if (typeof r.paymaster !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(r.paymaster)) throw bad("missing v0.7 paymaster address");
    const paymaster = getAddress(r.paymaster);
    if (cfg.allowedSponsorPaymasters && !cfg.allowedSponsorPaymasters.has(paymaster)) throw bad("unexpected paymaster address");
    const paymasterData = r.paymasterData ?? "0x";
    if (typeof paymasterData !== "string" || !BYTES.test(paymasterData) || (paymasterData.length - 2) / 2 > DEFAULT_LIMITS.maxAuxBytes) throw bad("bad paymasterData");
    const out: UpstreamFields = { paymaster, paymasterData: paymasterData.toLowerCase() };
    if (phase === "stub") {
      for (const field of ["paymasterVerificationGasLimit", "paymasterPostOpGasLimit"] as const) {
        const value = r[field];
        if (value === undefined || value === null) continue;
        if (typeof value !== "string" || !QUANTITY.test(value)) throw bad(`bad ${field}`);
        out[field] = `0x${BigInt(value).toString(16)}`;
      }
      if (typeof r.isFinal === "boolean") out.isFinal = r.isFinal;
    }
    return out;
  }

  // ── shared ────────────────────────────────────────────────────────────────

  private parseParams(params: unknown, chainId: number, phase: Phase): ParsedRequest {
    if (!Array.isArray(params) || params.length < 3 || params.length > 4) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "Expected [userOperation, entryPoint, chainId, context]");
    }
    let op: UserOperationV07;
    try {
      op = parseUserOperation(params[0], { requireGas: phase === "final" });
    } catch (error) {
      if (error instanceof UserOpValidationError) throw new JsonRpcError(RPC_INVALID_PARAMS, error.message);
      throw error;
    }
    const entryPoint = params[1];
    if (typeof entryPoint !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(entryPoint) || getAddress(entryPoint) !== getAddress(ss.NEXUS.ENTRY_POINT_V07)) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "Only EntryPoint v0.7 is supported");
    }
    const requestedChain = params[2];
    if (typeof requestedChain !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(requestedChain) || Number(BigInt(requestedChain)) !== chainId) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "chainId does not match this endpoint");
    }
    const context = params[3];
    if (context !== undefined && context !== null && (typeof context !== "object" || Array.isArray(context))) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "context must be an object");
    }
    if (context && JSON.stringify(context).length > 2_048) throw new JsonRpcError(RPC_INVALID_PARAMS, "context is too large");
    return { op, entryPoint: getAddress(entryPoint), context: (context as Record<string, unknown> | null | undefined) ?? null };
  }

  private async requireOwner(session: AuthSession, sender: string, chainId: number): Promise<void> {
    try {
      await this.owners.requireOwner(session, sender, chainId);
    } catch (error) {
      if (error instanceof ForbiddenException) throw new JsonRpcError(RPC_UNAUTHORIZED, "You are not the owner of this smart account");
      if (error instanceof ServiceUnavailableException) throw new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "Account ownership could not be verified, try again shortly");
      throw error;
    }
  }

  private async chainConfig(chainId: number): Promise<ChainPaymasterConfig> {
    const chain = await this.repository.findChain(chainId);
    if (!chain || !chain.isActive || chain.viewOnly) throw new JsonRpcError(RPC_INVALID_PARAMS, "Network is not active");
    const contract = (key: string) => chain.contracts?.find((item) => item.key === key)?.address ?? null;
    const usdc = contract("usdcToken");
    return this.config.chain(chainId, { erc20Paymaster: contract("paymaster"), erc20Tokens: usdc ? [usdc] : [] });
  }
}

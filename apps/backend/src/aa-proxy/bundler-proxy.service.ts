import * as ss from "@aa/smart-sessions";
import { ForbiddenException, Inject, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { getAddress } from "ethers";
import type { AuthSession } from "../auth/auth.service";
import { RpcError, getRpcGateway, sanitizeRpcMessage } from "../common/rpc";
import { EventBus } from "../events/event-bus";
import { AaProxyRepository } from "./aa-proxy.repository";
import { loadProxyConfig, type ProxyConfig } from "./proxy.config";
import {
  JsonRpcError,
  OwnershipCache,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_UNAUTHORIZED,
  RPC_UPSTREAM_UNAVAILABLE
} from "./proxy-guards";
import { UserOpValidationError, parseUserOperation, userOperationHashV07, type UserOperationV07 } from "./userop";

const HASH = /^0x[0-9a-fA-F]{64}$/;

/** Read-only bundler methods that need no ownership check (public data keyed by hash, or static info). */
const PASS_THROUGH = new Set(["eth_chainId", "eth_supportedEntryPoints"]);

/**
 * Bundler proxy. Apps and agents send ERC-4337 bundler calls here instead of to the provider, so:
 *  - the bundler API key never leaves the server,
 *  - only an allow-list of methods is forwarded, with strict parameter checks,
 *  - only the owner of a smart account can estimate or send its operations,
 *  - sends fail over to a second bundler (same UserOperation hash, so it is safe), and
 *  - every operation sent is recorded and tracked to a final state even if the app never reports it.
 */
@Injectable()
export class BundlerProxyService {
  private readonly logger = new Logger(BundlerProxyService.name);
  private readonly config: ProxyConfig = loadProxyConfig();

  constructor(
    private readonly repository: AaProxyRepository,
    private readonly owners: OwnershipCache,
    @Inject(EventBus) private readonly events: EventBus
  ) {}

  async handle(session: AuthSession, chainId: number, method: string, params: unknown): Promise<unknown> {
    const bundlerUrl = await this.bundlerUrl(chainId);
    const args = Array.isArray(params) ? params : params === undefined ? [] : null;
    if (args === null) throw new JsonRpcError(RPC_INVALID_PARAMS, "params must be an array");

    if (PASS_THROUGH.has(method)) {
      if (args.length !== 0) throw new JsonRpcError(RPC_INVALID_PARAMS, `${method} takes no parameters`);
      return this.forward(bundlerUrl, method, []);
    }
    if (this.config.extraBundlerMethods.has(method)) {
      if (args.length !== 0) throw new JsonRpcError(RPC_INVALID_PARAMS, `${method} takes no parameters`);
      return this.forward(bundlerUrl, method, []);
    }

    switch (method) {
      case "eth_getUserOperationReceipt":
      case "eth_getUserOperationByHash": {
        if (args.length !== 1 || typeof args[0] !== "string" || !HASH.test(args[0])) throw new JsonRpcError(RPC_INVALID_PARAMS, "Expected [userOpHash]");
        return this.forward(bundlerUrl, method, [args[0].toLowerCase()]);
      }
      case "eth_estimateUserOperationGas": {
        if (args.length < 2 || args.length > 3) throw new JsonRpcError(RPC_INVALID_PARAMS, "Expected [userOperation, entryPoint, stateOverride?]");
        const op = this.parseOp(args[0], false);
        const entryPoint = this.parseEntryPoint(args[1]);
        const stateOverride = args[2];
        if (stateOverride !== undefined && (typeof stateOverride !== "object" || stateOverride === null || Array.isArray(stateOverride)
          || JSON.stringify(stateOverride).length > 16_384)) {
          throw new JsonRpcError(RPC_INVALID_PARAMS, "stateOverride must be a small object");
        }
        await this.requireOwner(session, op.sender, chainId);
        return this.forward(bundlerUrl, method, stateOverride === undefined ? [op, entryPoint] : [op, entryPoint, stateOverride]);
      }
      case "eth_sendUserOperation": {
        if (args.length !== 2) throw new JsonRpcError(RPC_INVALID_PARAMS, "Expected [userOperation, entryPoint]");
        const op = this.parseOp(args[0], true);
        const entryPoint = this.parseEntryPoint(args[1]);
        await this.requireOwner(session, op.sender, chainId);
        return this.send(session, chainId, bundlerUrl, op, entryPoint);
      }
      default:
        throw new JsonRpcError(RPC_METHOD_NOT_FOUND, `Method ${method.slice(0, 64)} is not available through this proxy`);
    }
  }

  private async send(session: AuthSession, chainId: number, bundlerUrl: string, op: UserOperationV07, entryPoint: string): Promise<string> {
    const expected = userOperationHashV07(op, entryPoint, chainId);
    let returned: string;
    try {
      // Idempotent: if one bundler times out, another may receive it; "already known" there means success.
      const result = await getRpcGateway().call<string>(bundlerUrl, "eth_sendUserOperation", [op, entryPoint], { timeoutMs: 30_000, idempotentResult: expected });
      returned = typeof result === "string" && HASH.test(result) ? result.toLowerCase() : expected;
    } catch (error) {
      if (error instanceof RpcError && error.details.ambiguous) {
        // We cannot tell whether a bundler took it. Track it anyway: the tracker will settle it as confirmed or dropped.
        await this.record(session, chainId, op, expected, "ambiguous");
        throw new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "The bundler did not confirm receipt. The operation is being tracked; check its status before resending.", { userOpHash: expected, ambiguous: true });
      }
      throw this.mapError(error);
    }
    if (returned !== expected) this.logger.warn(`Bundler returned hash ${returned.slice(0, 12)}... but we computed ${expected.slice(0, 12)}...`);
    await this.record(session, chainId, op, returned, "accepted");
    return returned;
  }

  private async record(session: AuthSession, chainId: number, op: UserOperationV07, userOpHash: string, how: string): Promise<void> {
    try {
      const { account, created } = await this.repository.recordSubmitted({ chainId, sender: op.sender, ownerEoa: session.sub, userOpHash, callData: op.callData });
      if (created) {
        await this.events.publish({
          type: "userop.submitted", chainId, account: op.sender, owner: account.ownerEoa, userOpHash, source: "bundler-proxy", reason: how === "ambiguous" ? "ambiguous" : undefined
        });
      }
    } catch (error) {
      // The send itself succeeded; failing to record must not turn it into an error the app would retry.
      this.logger.warn(`Could not record submitted UserOperation: ${(error as Error).message}`);
    }
  }

  private async forward(url: string, method: string, params: unknown[]): Promise<unknown> {
    try {
      return await getRpcGateway().call<unknown>(url, method, params, { timeoutMs: 20_000 });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /** Deterministic bundler errors (AA codes, invalid params) go back to the caller with their code; the rest are generic. */
  private mapError(error: unknown): JsonRpcError {
    if (error instanceof JsonRpcError) return error;
    if (error instanceof RpcError) {
      if (error.kind === "deterministic") return new JsonRpcError(error.details.code ?? RPC_INVALID_PARAMS, sanitizeRpcMessage(error.message, 300));
      if (error.kind === "denied") return new JsonRpcError(RPC_METHOD_NOT_FOUND, "Method not allowed");
    }
    return new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "Bundler is unavailable, try again shortly");
  }

  private parseOp(raw: unknown, forSend: boolean): UserOperationV07 {
    try {
      return parseUserOperation(raw, { requireGas: forSend, requireSignature: forSend });
    } catch (error) {
      if (error instanceof UserOpValidationError) throw new JsonRpcError(RPC_INVALID_PARAMS, error.message);
      throw error;
    }
  }

  private parseEntryPoint(raw: unknown): string {
    if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(raw) || getAddress(raw) !== getAddress(ss.NEXUS.ENTRY_POINT_V07)) {
      throw new JsonRpcError(RPC_INVALID_PARAMS, "Only EntryPoint v0.7 is supported");
    }
    return getAddress(raw);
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

  private async bundlerUrl(chainId: number): Promise<string> {
    const chain = await this.repository.findChain(chainId);
    if (!chain || !chain.isActive || chain.viewOnly) throw new JsonRpcError(RPC_INVALID_PARAMS, "Network is not active");
    if (!chain.bundlerUrl) throw new JsonRpcError(RPC_UPSTREAM_UNAVAILABLE, "No bundler is configured for this network");
    return chain.bundlerUrl;
  }
}

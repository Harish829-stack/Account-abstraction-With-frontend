import { Body, Controller, Get, HttpCode, Logger, Param, Post, Req } from "@nestjs/common";
import type { AuthSession } from "../auth/auth.service";
import { parseChainId } from "../common/validation";
import { BundlerProxyService } from "./bundler-proxy.service";
import { PaymasterService } from "./paymaster.service";
import { loadProxyConfig } from "./proxy.config";
import {
  JsonRpcError,
  PerUserRateLimiter,
  RPC_INTERNAL,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_RATE_LIMITED
} from "./proxy-guards";
import { SponsorshipRepository } from "./sponsorship.repository";

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

type Handler = (session: AuthSession, chainId: number, method: string, params: unknown) => Promise<unknown>;
const MAX_BATCH = 10;

/**
 * JSON-RPC endpoints for wallets, the frontend and agents. Both sit behind the global AuthGuard, which also enforces
 * that :chainId equals the signed-in session's chain.
 *
 *   POST /bundler/:chainId     ERC-4337 bundler methods (allow-listed)
 *   POST /paymaster/:chainId   ERC-7677 paymaster web service (pm_getPaymasterStubData / pm_getPaymasterData)
 *
 * Errors are JSON-RPC errors in an HTTP 200, as JSON-RPC clients (viem, permissionless, ethers) expect.
 */
@Controller()
export class AaProxyController {
  private readonly logger = new Logger(AaProxyController.name);
  private readonly config = loadProxyConfig();

  constructor(
    private readonly bundler: BundlerProxyService,
    private readonly paymaster: PaymasterService,
    private readonly limiter: PerUserRateLimiter
  ) {}

  @Post("bundler/:chainId")
  @HttpCode(200)
  bundlerRpc(@Req() req: { auth: AuthSession }, @Param("chainId") chainId: string, @Body() body: unknown) {
    if (!this.config.bundlerProxyEnabled) return this.disabled(body);
    return this.dispatch(req.auth, chainId, body, (s, c, m, p) => this.bundler.handle(s, c, m, p));
  }

  @Post("paymaster/:chainId")
  @HttpCode(200)
  paymasterRpc(@Req() req: { auth: AuthSession }, @Param("chainId") chainId: string, @Body() body: unknown) {
    if (!this.config.paymasterProxyEnabled) return this.disabled(body);
    return this.dispatch(req.auth, chainId, body, (s, c, m, p) => this.paymaster.handle(s, c, m, p));
  }

  private async dispatch(session: AuthSession, rawChainId: string, body: unknown, handler: Handler) {
    const chainId = parseChainId(rawChainId);
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_BATCH) return this.error(null, new JsonRpcError(RPC_INVALID_REQUEST, `Batches must hold 1-${MAX_BATCH} requests`));
      return Promise.all(body.map((item) => this.one(session, chainId, item, handler)));
    }
    return this.one(session, chainId, body, handler);
  }

  private async one(session: AuthSession, chainId: number, raw: unknown, handler: Handler) {
    const request = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonRpcRequest;
    const id = typeof request.id === "number" || typeof request.id === "string" ? request.id : null;
    try {
      if (request.jsonrpc !== "2.0" || typeof request.method !== "string" || request.method.length > 64) {
        throw new JsonRpcError(RPC_INVALID_REQUEST, "Invalid JSON-RPC request");
      }
      if (!this.limiter.take(session.sub)) throw new JsonRpcError(RPC_RATE_LIMITED, "Too many requests, slow down");
      const result = await handler(session, chainId, request.method, request.params);
      return { jsonrpc: "2.0", id, result: result ?? null };
    } catch (error) {
      return this.error(id, error);
    }
  }

  private error(id: unknown, error: unknown) {
    if (error instanceof JsonRpcError) {
      return { jsonrpc: "2.0", id, error: { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) } };
    }
    // Never echo internal errors: they can carry provider URLs or stack details.
    this.logger.warn(`Proxy request failed: ${(error as Error)?.message?.slice(0, 200)}`);
    return { jsonrpc: "2.0", id, error: { code: RPC_INTERNAL, message: "Internal error" } };
  }

  private disabled(body: unknown) {
    const id = body && typeof body === "object" && !Array.isArray(body) ? (body as JsonRpcRequest).id ?? null : null;
    return { jsonrpc: "2.0", id, error: { code: RPC_METHOD_NOT_FOUND, message: "This proxy is disabled" } };
  }
}

/** Admin-only (global guard): today's sponsorship usage per chain, for budget monitoring. */
@Controller("admin/paymaster")
export class PaymasterAdminController {
  constructor(private readonly sponsorships: SponsorshipRepository) {}

  @Get("usage/:chainId")
  usage(@Param("chainId") chainId: string) {
    return this.sponsorships.usageToday(parseChainId(chainId));
  }
}

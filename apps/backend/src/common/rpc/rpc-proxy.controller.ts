import { BadRequestException, Body, Controller, HttpCode, HttpStatus, NotFoundException, Param, Post } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { parseChainId } from "../validation";
import { sanitizeRpcMessage } from "./classify";
import { getRpcGateway } from "./index";

/** Read-only methods other services may use. Nothing that sends a transaction or touches an account key. */
export const PROXY_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory",
  "eth_getBalance", "eth_getCode", "eth_getStorageAt", "eth_getTransactionCount", "eth_call", "eth_estimateGas",
  "eth_getLogs", "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_simulateV1"
]);

interface RpcEnvelope { jsonrpc: "2.0"; id: unknown; result?: unknown; error?: { code: number; message: string } }

/**
 * Internal JSON-RPC endpoint for the other services (chatbot, financial agent). They used to hold the chain's RPC URL
 * and call it directly, which bypassed the gateway's cache, single-flight, rate budget, failover and circuit breaker.
 * Pointing their providers here puts every service behind the same gateway. Authenticated with the service token by
 * the global guard (path /internal/rpc/*), single requests only, read-only methods only.
 */
@Controller("internal/rpc")
export class RpcProxyController {
  constructor(private readonly prisma: PrismaService) {}

  @Post(":chainId")
  @HttpCode(HttpStatus.OK)
  async forward(@Param("chainId") chainIdParam: string, @Body() body: unknown): Promise<RpcEnvelope> {
    const chainId = parseChainId(chainIdParam);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequestException("Send one JSON-RPC request per call");
    const { id = null, method, params = [] } = body as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof method !== "string" || !PROXY_ALLOWED_METHODS.has(method)) throw new BadRequestException(`Method ${String(method)} is not allowed`);
    if (!Array.isArray(params)) throw new BadRequestException("params must be an array");

    const chain = await this.prisma.chain.findUnique({ where: { chainId }, select: { isActive: true, rpcUrl: true } });
    if (!chain?.isActive || !chain.rpcUrl) throw new NotFoundException(`Chain ${chainId} is not available`);
    try {
      const result = await getRpcGateway().call<unknown>(chain.rpcUrl, method, params, { timeoutMs: 12_000 });
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      return { jsonrpc: "2.0", id, error: { code: -32000, message: sanitizeRpcMessage((error as Error).message || "RPC failed", 300) } };
    }
  }
}

import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req } from "@nestjs/common";
import { getAddress } from "ethers";
import type { AuthRequest } from "../auth/auth.guard";
import { AccountsRepository } from "../accounts/accounts.repository";
import { parseAddress, parseBytes32, parseChainId, parseOptionalHex } from "../common/validation";
import { ChainReadsService } from "./chain-reads.service";

/**
 * Chain data the browser used to read from an RPC node itself. Everything here is a short-cached, batched read made by
 * the backend (through the RPC gateway), so the number of RPC calls depends on the number of accounts and chains, not
 * on how many tabs or page visits there are. The auth guard has already checked that the session chain matches
 * `chainId` and that the signed-in wallet owns `:address`.
 */
@Controller("chain")
export class ChainReadsController {
  constructor(
    private readonly reads: ChainReadsService,
    private readonly accounts: AccountsRepository
  ) {}

  private chainOf(chainId: unknown, req: AuthRequest): number {
    return chainId ? parseChainId(chainId) : req.auth.chainId;
  }

  /** Modules, EntryPoint deposit and the owner's own ETH/USDC balance for one account. */
  @Get("accounts/:address/state")
  async accountState(@Param("address") address: string, @Req() req: AuthRequest, @Query("chainId") chainId?: string) {
    const account = parseAddress(address, "address");
    const chain = this.chainOf(chainId, req);
    const row = await this.accounts.findSmartAccount(account, chain);
    if (!row || row.ownerEoa.toLowerCase() !== req.auth.sub.toLowerCase()) throw new NotFoundException("Smart account not found");
    return { address: account.toLowerCase(), chainId: chain, ...(await this.reads.accountState(getAddress(account), chain, getAddress(row.ownerEoa))), serverTime: new Date().toISOString() };
  }

  /** The signed-in wallet's own balances. Needs no smart account, so it works on first connect. */
  @Get("owner")
  owner(@Req() req: AuthRequest, @Query("chainId") chainId?: string) {
    return this.reads.ownerState(getAddress(req.auth.sub), this.chainOf(chainId, req));
  }

  /** Fresh EntryPoint nonce for the account and nonce key (decimal or 0x hex, up to 192 bits). */
  @Get("accounts/:address/nonce")
  async nonce(@Param("address") address: string, @Req() req: AuthRequest, @Query("chainId") chainId?: string, @Query("key") key?: string) {
    const chain = this.chainOf(chainId, req);
    return this.reads.nonce(getAddress(parseAddress(address, "address")), chain, key ?? "0");
  }

  @Get("paymaster")
  paymaster(@Req() req: AuthRequest, @Query("chainId") chainId?: string) {
    return this.reads.paymasterState(this.chainOf(chainId, req));
  }

  @Get("fees")
  fees(@Req() req: AuthRequest, @Query("chainId") chainId?: string) {
    return this.reads.fees(this.chainOf(chainId, req));
  }

  /** Counterfactual smart account address of the signed-in wallet. Only your own address can be asked for. */
  @Get("predict")
  predict(@Req() req: AuthRequest, @Query("owner") owner: string, @Query("chainId") chainId?: string) {
    const parsed = parseAddress(owner, "owner");
    if (parsed.toLowerCase() !== req.auth.sub.toLowerCase()) throw new ForbiddenException("owner must be the signed-in wallet");
    return this.reads.predict(getAddress(parsed), this.chainOf(chainId, req));
  }

  /** Allow-listed views of the recovery and passkey validators. Returns raw return data; the browser decodes it. */
  @Post("module-read")
  moduleRead(@Req() req: AuthRequest, @Body() body: Record<string, unknown>) {
    const data = parseOptionalHex(body.data, "data");
    if (!data || data.length < 10) throw new BadRequestException("data must be call data");
    return this.reads.moduleRead(this.chainOf(body.chainId, req), parseAddress(body.to, "to"), data);
  }

  @Get("quote")
  quote(@Req() req: AuthRequest, @Query("amountIn") amountIn: string, @Query("fee") fee?: string, @Query("chainId") chainId?: string) {
    return this.reads.quote(this.chainOf(chainId, req), String(amountIn ?? ""), fee ? Number(fee) : 3000);
  }
}

/** Multisig reads for the admin page. The auth guard requires an admin session for everything under /admin. */
@Controller("admin/multisig")
export class AdminMultisigController {
  constructor(private readonly reads: ChainReadsService) {}

  @Get()
  state(@Req() req: AuthRequest, @Query("chainId") chainId?: string, @Query("txHash") txHash?: string) {
    return this.reads.multisig(chainId ? parseChainId(chainId) : req.auth.chainId, txHash ? parseBytes32(txHash, "txHash") : undefined);
  }

  @Post("hash")
  hash(@Req() req: AuthRequest, @Body() body: Record<string, unknown>, @Query("chainId") chainId?: string) {
    const operation = Number(body.operation ?? 0);
    if (!Number.isInteger(operation) || operation < 0 || operation > 1) throw new BadRequestException("operation must be 0 or 1");
    let value: bigint; let nonce: bigint;
    try { value = BigInt(String(body.value ?? "0")); nonce = BigInt(String(body.nonce ?? "0")); } catch { throw new BadRequestException("value and nonce must be integers"); }
    return this.reads.multisigTransactionHash(chainId ? parseChainId(chainId) : req.auth.chainId, {
      to: parseAddress(body.to, "to"), value, data: parseOptionalHex(body.data, "data") ?? "0x", operation, nonce
    });
  }
}

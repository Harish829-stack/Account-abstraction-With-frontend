import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req } from "@nestjs/common";
import type { AuthRequest } from "../auth/auth.guard";
import {
  parseAddress,
  parseChainId,
  parseOptionalDate,
  parseOptionalHex,
  parsePositiveInteger
} from "../common/validation";
import { AccountsService } from "./accounts.service";
import { AccountsRepository } from "./accounts.repository";
import type { SmartAccountResponse, UserOperationHistoryItem } from "./accounts.types";

@Controller("accounts")
export class AccountsController {
  constructor(
    private readonly accountsService: AccountsService,
    private readonly accountsRepository: AccountsRepository
  ) {}

  @Post("upsert")
  async upsertSmartAccount(@Body() body: Record<string, unknown>, @Req() req: AuthRequest): Promise<SmartAccountResponse> {
    const ownerEoa = parseAddress(body.ownerEoa, "ownerEoa");
    if (ownerEoa.toLowerCase() !== req.auth.sub.toLowerCase()) throw new ForbiddenException("ownerEoa must be the signed-in wallet");
    return this.accountsService.upsertSmartAccount({
      address: parseAddress(body.address, "address"),
      ownerEoa,
      chainId: parseChainId(body.chainId),
      salt: parseOptionalHex(body.salt, "salt") || "0x",
      deployedAt: parseOptionalDate(body.deployedAt, "deployedAt")
    });
  }

  @Get(":address")
  async getSmartAccount(
    @Param("address") address: string,
    @Req() req: AuthRequest,
    @Query("chainId") chainId?: string
  ): Promise<SmartAccountResponse | SmartAccountResponse[]> {
    const account = await this.accountsService.getSmartAccount(
      parseAddress(address, "address"),
      chainId ? parseChainId(chainId) : req.auth.chainId
    );
    return chainId ? account : Array.isArray(account) ? account : [account];
  }

  @Get(":address/history")
  async getHistory(
    @Param("address") address: string,
    @Query("chainId") chainId: string,
    @Query("limit") limit?: string
  ): Promise<UserOperationHistoryItem[]> {
    return this.accountsService.getHistory(
      parseAddress(address, "address"),
      parseChainId(chainId),
      limit ? parsePositiveInteger(limit, "limit") : undefined
    );
  }

  /**
   * GET /accounts/:address/overview?chainId=...
   * Everything the wallet UI shows about an account's chain state, from Postgres only: no RPC, no sync trigger.
   * The backend keeps these rows fresh (webhooks, scheduler) and pushes `balance.changed` over SSE when they change,
   * so the browser reads this once per view and again only when an event says something changed.
   * Only the account's owner may read it; anything else looks like "not found".
   */
  @Get(":address/overview")
  async getOverview(
    @Param("address") address: string,
    @Req() req: AuthRequest,
    @Query("chainId") chainId?: string
  ) {
    const parsedAddress = parseAddress(address, "address");
    const parsedChainId = chainId ? parseChainId(chainId) : req.auth.chainId;
    const account = await this.accountsRepository.findSmartAccount(parsedAddress, parsedChainId);
    if (!account || account.ownerEoa.toLowerCase() !== req.auth.sub.toLowerCase()) throw new NotFoundException("Smart account not found");
    const [ledger, market] = await Promise.all([
      this.accountsRepository.getLedger(parsedAddress, parsedChainId),
      this.accountsRepository.getChainMarketData(parsedChainId)
    ]);
    return { address: parsedAddress.toLowerCase(), chainId: parsedChainId, ledger, market, serverTime: new Date().toISOString() };
  }

  /**
   * GET /accounts/:address/ledger?chainId=...
   * Returns the cached on-chain state for a smart account from Postgres.
   * Used by the financial-agent sidecar — no blockchain calls made here.
   */
  @Get(":address/ledger")
  async getLedger(
    @Param("address") address: string,
    @Query("chainId") chainId: string
  ) {
    return this.accountsRepository.getLedger(
      parseAddress(address, "address"),
      parseChainId(chainId)
    );
  }
}

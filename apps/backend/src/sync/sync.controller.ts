import { Controller, Post, Param, Body, HttpCode, HttpStatus, BadRequestException, HttpException, NotFoundException, Req } from "@nestjs/common";
import type { AuthRequest } from "../auth/auth.guard";
import { SyncService, VALID_ACTION_TAGS } from "./sync.service";
import { AccountsRepository } from "../accounts/accounts.repository";
import { isActionTag, type ActionTag } from "../common/action-tags";
import { parseAddress, parseChainId, parseOptionalString } from "../common/validation";
import { describeEnabledChains, isChainEnabled } from "../config/chains-env";

function requireSupportedChain(chainId: number): void {
  if (!isChainEnabled(chainId)) {
    throw new BadRequestException(`Chain ${chainId} is not enabled (enabled: ${describeEnabledChains()})`);
  }
}

/** Per-owner request budget for the sync endpoints (in memory; each instance counts its own traffic). */
const SYNC_LIMIT = Number(process.env.SYNC_ENDPOINT_LIMIT_PER_MIN) > 0 ? Number(process.env.SYNC_ENDPOINT_LIMIT_PER_MIN) : 20;
const SYNC_WINDOW_MS = 60_000;

@Controller("accounts")
export class SyncController {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly syncService: SyncService,
    private readonly repo: AccountsRepository,
  ) {}

  /** Only the account's owner may trigger a chain read for it, and only so often: each sync costs RPC calls. */
  private async authorize(req: AuthRequest, address: string, chainId: number): Promise<void> {
    const owner = req.auth.sub.toLowerCase();
    const account = await this.repo.findSmartAccount(address, chainId);
    if (!account || account.ownerEoa.toLowerCase() !== owner) throw new NotFoundException("Smart account not found");
    const now = Date.now();
    const key = `${owner}:${chainId}:${address.toLowerCase()}`;
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < SYNC_WINDOW_MS);
    if (recent.length >= SYNC_LIMIT) throw new HttpException("Too many sync requests for this account", HttpStatus.TOO_MANY_REQUESTS);
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 5_000) for (const [k, v] of this.hits) if (v.every((at) => now - at >= SYNC_WINDOW_MS)) this.hits.delete(k);
  }

  /**
   * POST /accounts/:address/sync
   * Body: { chainId, actionTag, txHash? }
   * Called by the frontend markConfirmed callback and bootstrap FULL_SYNC on connect.
   * Returns 202 — processing is async, response does not wait for chain read.
   */
  @Post(":address/sync")
  @HttpCode(HttpStatus.ACCEPTED)
  async syncAccount(
    @Param("address") address: string,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthRequest
  ): Promise<{ queued: true }> {
    const saAddress = parseAddress(address, "address");
    const chainId   = parseChainId(body.chainId);
    requireSupportedChain(chainId);
    await this.authorize(req, saAddress, chainId);
    const txHash    = parseOptionalString(body.txHash, "txHash", 66);

    const rawTags = Array.isArray(body.actionTags) ? body.actionTags : [body.actionTag];
    if (rawTags.length === 0 || !rawTags.every(isActionTag)) {
      throw new BadRequestException(
        `actionTag/actionTags must contain only: ${[...VALID_ACTION_TAGS].join(", ")}`
      );
    }

    // Fire-and-forget — do not await so the client gets 202 immediately
    void this.syncService.syncAccountTags(saAddress, chainId, rawTags as ActionTag[], txHash).catch(
      (err: Error) => console.warn(`[SyncController] sync failed silently: ${err.message}`)
    );

    return { queued: true };
  }

  /**
   * POST /accounts/:address/sync-await
   * Same as /sync but awaits completion and returns the updated ledger.
   * Used by frontend on wallet connect (FULL_SYNC) so it gets fresh data.
   */
  @Post(":address/sync-await")
  @HttpCode(HttpStatus.OK)
  async syncAccountAndWait(
    @Param("address") address: string,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthRequest
  ) {
    const saAddress = parseAddress(address, "address");
    const chainId   = parseChainId(body.chainId);
    requireSupportedChain(chainId);
    await this.authorize(req, saAddress, chainId);
    const txHash    = parseOptionalString(body.txHash, "txHash", 66);

    const rawTags = Array.isArray(body.actionTags)
      ? body.actionTags
      : [typeof body.actionTag === "string" ? body.actionTag : "FULL_SYNC"];
    if (rawTags.length === 0 || !rawTags.every(isActionTag)) {
      throw new BadRequestException(`actionTag must be one of: ${[...VALID_ACTION_TAGS].join(", ")}`);
    }

    // Await the sync so the response contains fresh on-chain data
    await this.syncService.syncAccountTags(saAddress, chainId, rawTags as ActionTag[], txHash);

    // Return the freshly updated ledger
    const ledger = await this.repo.getLedger(saAddress, chainId);
    return ledger ?? { synced: true };
  }
}

import { BadRequestException, Body, Controller, Get, Post } from "@nestjs/common";
import { parseChainId } from "../common/validation";
import { loadWebhookConfig } from "./webhook.config";
import { WebhookAddressSyncService } from "./webhook-address-sync.service";
import { WebhookRepository } from "./webhook.repository";

/** Admin-only (the global guard protects everything under /admin). */
@Controller("admin/webhooks")
export class WebhookAdminController {
  private readonly config = loadWebhookConfig();

  constructor(
    private readonly repository: WebhookRepository,
    private readonly sync: WebhookAddressSyncService
  ) {}

  @Get("status")
  async status() {
    const stats = await this.repository.stats();
    const oldest = stats.oldestPendingAt ? Math.round((Date.now() - stats.oldestPendingAt.getTime()) / 1000) : 0;
    return {
      enabled: this.config.enabled,
      registeredChains: Object.keys(this.config.webhookIds).map(Number),
      counts: stats.counts,
      oldestPendingSeconds: oldest,
      lastReceivedAt: stats.lastReceivedAt,
      unsyncedAccounts: stats.unsyncedAccounts
    };
  }

  /** Forces every address (optionally one chain's) to be registered with the provider again. */
  @Post("resync")
  async resync(@Body() body: { chainId?: unknown } | undefined) {
    let chainId: number | undefined;
    if (body?.chainId !== undefined) {
      try {
        chainId = parseChainId(body.chainId);
      } catch {
        throw new BadRequestException("Invalid chainId");
      }
    }
    return { reset: await this.sync.resync(chainId) };
  }
}

import { BadRequestException, Body, Controller, Get, Post } from "@nestjs/common";
import { parseChainId } from "../common/validation";
import { WebhookHealthService } from "./webhook-health.service";
import { WebhookKeyStore } from "./webhook-keystore.service";
import { WebhookManagerService } from "./webhook-manager.service";
import { WebhookRegistryRepository } from "./webhook-registry.repository";
import { loadWebhookConfig } from "./webhook.config";
import { WebhookRepository } from "./webhook.repository";

/** Admin-only (the global guard protects everything under /admin). Never returns keys, tokens or full URLs. */
@Controller("admin/webhooks")
export class WebhookAdminController {
  private readonly config = loadWebhookConfig();

  constructor(
    private readonly repository: WebhookRepository,
    private readonly registry: WebhookRegistryRepository,
    private readonly manager: WebhookManagerService,
    private readonly health: WebhookHealthService,
    private readonly keyStore: WebhookKeyStore
  ) {}

  @Get("status")
  async status() {
    const stats = await this.repository.stats();
    const oldest = stats.oldestPendingAt ? Math.round((Date.now() - stats.oldestPendingAt.getTime()) / 1000) : 0;
    const rows = await this.registry.listRows();
    const chainIds = [...new Set(rows.map((row) => row.chainId))];
    const beat = await this.registry.lastBeat("webhook-receiver").catch(() => null);
    return {
      enabled: this.config.enabled,
      managed: this.config.manage,
      managedProblem: this.config.manageProblem ?? null,
      publicHost: this.config.publicUrl ? new URL(this.config.publicUrl).host : null,
      path: this.health.status(),
      lastHeartbeatAt: beat,
      webhooks: rows.map((row) => ({
        chainId: row.chainId,
        kind: row.kind,
        name: row.name,
        status: row.status,
        accounts: row.addressCount,
        urlMatches: this.config.publicUrl ? row.url === `${this.config.publicUrl}/webhooks/alchemy` : null
      })),
      pendingAccounts: await this.registry.pendingCounts(chainIds),
      lastReconcile: this.manager.lastRun(),
      counts: stats.counts,
      oldestPendingSeconds: oldest,
      lastReceivedAt: stats.lastReceivedAt
    };
  }

  /** Runs a management pass now, ignoring failure backoff. */
  @Post("reconcile")
  async reconcile() {
    this.manager.forget();
    return this.manager.reconcile();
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
    const cleared = await this.registry.clearSubscriptions(chainId);
    this.manager.forget();
    this.keyStore.invalidate();
    return { reset: cleared.count };
  }

  /** Refreshes every account from chain (what happens automatically after downtime). */
  @Post("refresh-all")
  async refreshAll() {
    return this.health.fullReconcile("requested by an admin");
  }
}

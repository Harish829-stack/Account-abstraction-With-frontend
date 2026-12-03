import { Module } from "@nestjs/common";
import { IndexerModule } from "../indexer/indexer.module";
import { SyncModule } from "../sync/sync.module";
import { AlchemyWebhookClient } from "./alchemy-webhook.client";
import { WebhookAccountRefresher } from "./webhook-account-refresher.service";
import { WebhookAdminController } from "./webhook-admin.controller";
import { WebhookHealthService } from "./webhook-health.service";
import { WebhookKeyStore } from "./webhook-keystore.service";
import { WebhookManagerService } from "./webhook-manager.service";
import { WebhookRegistryRepository } from "./webhook-registry.repository";
import { WebhookController } from "./webhook.controller";
import { WebhookProcessor } from "./webhook.processor";
import { WebhookRepository } from "./webhook.repository";
import { WebhookService } from "./webhook.service";

@Module({
  imports: [IndexerModule, SyncModule],
  controllers: [WebhookController, WebhookAdminController],
  providers: [
    WebhookRepository,
    WebhookRegistryRepository,
    WebhookKeyStore,
    WebhookService,
    WebhookProcessor,
    AlchemyWebhookClient,
    WebhookAccountRefresher,
    WebhookManagerService,
    WebhookHealthService
  ]
})
export class WebhooksModule {}

import { Module } from "@nestjs/common";
import { IndexerModule } from "../indexer/indexer.module";
import { AlchemyWebhookClient } from "./alchemy-webhook.client";
import { WebhookAddressSyncService } from "./webhook-address-sync.service";
import { WebhookAdminController } from "./webhook-admin.controller";
import { WebhookController } from "./webhook.controller";
import { WebhookProcessor } from "./webhook.processor";
import { WebhookRepository } from "./webhook.repository";
import { WebhookService } from "./webhook.service";

@Module({
  imports: [IndexerModule],
  controllers: [WebhookController, WebhookAdminController],
  providers: [WebhookRepository, WebhookService, WebhookProcessor, AlchemyWebhookClient, WebhookAddressSyncService]
})
export class WebhooksModule {}

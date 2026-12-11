import { Test } from "@nestjs/testing";
import { AppModule } from "../src/app.module";
import { AaProxyController, PaymasterAdminController } from "../src/aa-proxy/aa-proxy.controller";
import { RpcAdminController } from "../src/common/rpc/rpc-admin.controller";
import { EventBus, InMemoryEventBus } from "../src/events/event-bus";
import { EventsController } from "../src/events/events.controller";
import { IndexerCatchUpService } from "../src/indexer/indexer-catchup.service";
import { IndexerService } from "../src/indexer/indexer.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { ReceiptsService } from "../src/receipts/receipts.service";
import { WebhookController } from "../src/webhooks/webhook.controller";
import { WebhookProcessor } from "../src/webhooks/webhook.processor";
import { WebhookHealthService } from "../src/webhooks/webhook-health.service";
import { WebhookManagerService } from "../src/webhooks/webhook-manager.service";

describe("module wiring", () => {
  it("resolves every provider of the whole application", async () => {
    const saved = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(PrismaService).useValue({})
        .compile();
      expect(moduleRef.get(WebhookController)).toBeDefined();
      expect(moduleRef.get(WebhookProcessor)).toBeDefined();
      expect(moduleRef.get(WebhookManagerService)).toBeDefined();
      expect(moduleRef.get(WebhookHealthService)).toBeDefined();
      expect(moduleRef.get(RpcAdminController).status()).toEqual({ pools: expect.any(Array) });
      expect(moduleRef.get(AaProxyController)).toBeDefined();
      expect(moduleRef.get(PaymasterAdminController)).toBeDefined();
      expect(moduleRef.get(EventsController)).toBeDefined();
      expect(moduleRef.get(IndexerCatchUpService)).toBeDefined();
      expect(moduleRef.get(ReceiptsService)).toBeDefined();
      // Without REDIS_URL the bus is the in-process one, and the indexer gets it (events are published).
      expect(moduleRef.get(EventBus)).toBeInstanceOf(InMemoryEventBus);
      expect((moduleRef.get(IndexerService) as unknown as { events?: unknown }).events).toBeInstanceOf(InMemoryEventBus);
      await moduleRef.get(EventBus).close();
    } finally {
      if (saved !== undefined) process.env.REDIS_URL = saved;
    }
  });
});

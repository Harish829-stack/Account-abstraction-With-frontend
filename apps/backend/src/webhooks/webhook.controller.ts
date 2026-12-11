import { Controller, Headers, HttpCode, Post, Req } from "@nestjs/common";
import { WebhookService, type IngestResult } from "./webhook.service";

/** Public route (listed in the AuthGuard allowlist). Trust comes from the HMAC signature, not a session. */
@Controller("webhooks")
export class WebhookController {
  constructor(private readonly webhooks: WebhookService) {}

  @Post("alchemy")
  @HttpCode(200)
  receive(
    @Req() req: { rawBody?: Buffer },
    @Headers("x-alchemy-signature") signature: string | undefined
  ): Promise<IngestResult> {
    return this.webhooks.ingestAlchemy(req.rawBody, signature);
  }
}

import {
  BadRequestException,
  Injectable,
  Logger,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException
} from "@nestjs/common";
import { WebhookKeyStore } from "./webhook-keystore.service";
import { loadWebhookConfig, type WebhookConfig } from "./webhook.config";
import { parseAlchemyWebhook } from "./webhook.parser";
import { WebhookRepository } from "./webhook.repository";
import { matchAlchemySigningKey } from "./webhook.signature";

export interface IngestResult {
  status: "accepted" | "duplicate" | "stale" | "ignored";
}

/**
 * Receiving side. Order matters and is deliberate:
 *   1. refuse if not configured (an unsigned receiver would be an open door)
 *   2. verify the signature over the raw bytes, before parsing anything
 *   3. store the raw event (deduplicated) and answer immediately
 * All real work happens later in the processor, so slow RPC or a database hiccup in processing
 * never causes provider-side timeouts and redelivery storms.
 */
@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);
  private readonly config: WebhookConfig = loadWebhookConfig();

  constructor(
    private readonly repository: WebhookRepository,
    private readonly keyStore: WebhookKeyStore
  ) {}

  async ingestAlchemy(rawBody: Buffer | undefined, signature: string | undefined): Promise<IngestResult> {
    if (!this.config.enabled) throw new ServiceUnavailableException("Webhook ingestion is not enabled");
    if (!rawBody || rawBody.length === 0) throw new BadRequestException("Empty body");
    if (rawBody.length > this.config.maxBodyBytes) throw new PayloadTooLargeException("Webhook body too large");

    // A database failure here is the provider's cue to retry later, which is what we want.
    let snapshot;
    try {
      snapshot = await this.keyStore.snapshot();
    } catch {
      throw new ServiceUnavailableException("Webhook keys unavailable");
    }

    // The key that verifies the body tells us which webhook sent it. Chain mapping uses that, never the body's claim,
    // so a body signed for one webhook cannot pose as another (another chain).
    const signedBy = matchAlchemySigningKey(rawBody, signature, snapshot.keys);
    if (signedBy === null) {
      this.logger.warn("Rejected webhook with an invalid signature");
      throw new UnauthorizedException("Invalid signature");
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw new BadRequestException("Body is not valid JSON");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new BadRequestException("Unexpected payload shape");

    const claimedWebhookId = (payload as { webhookId?: unknown }).webhookId;
    if (typeof claimedWebhookId === "string" && claimedWebhookId !== signedBy) {
      this.logger.warn("Rejected webhook whose body names a different webhook than the key that signed it");
      throw new UnauthorizedException("Invalid signature");
    }

    const origin = snapshot.origins.get(signedBy);
    const parsed = parseAlchemyWebhook(rawBody, payload, { webhookId: signedBy, chainId: origin?.chainId ?? null });
    // A block with no matching logs (custom webhooks can be configured to fire every block) or an empty activity list
    // has nothing to act on. Acknowledge without storing, so the table holds only real work.
    if (parsed.empty) return { status: "ignored" };
    // Alchemy signatures carry no timestamp, so an old captured delivery could be replayed. Webhooks are only hints and
    // the poller covers every block, so anything outside the replay window is acknowledged and ignored.
    if (parsed.createdAtMs !== null && Date.now() - parsed.createdAtMs > this.config.replayWindowMs) {
      return { status: "stale" };
    }
    const inserted = await this.repository.insertEvent({
      provider: "alchemy",
      externalId: parsed.externalId,
      webhookId: parsed.webhookId,
      chainId: parsed.chainId,
      hintFromBlock: parsed.hintFromBlock,
      hintToBlock: parsed.hintToBlock,
      hintAddresses: parsed.hintAddresses,
      payload
    });
    return { status: inserted ? "accepted" : "duplicate" };
  }
}

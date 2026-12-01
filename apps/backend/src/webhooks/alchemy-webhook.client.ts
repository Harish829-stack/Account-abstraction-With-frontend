import { Injectable } from "@nestjs/common";
import { sanitizeRpcMessage } from "../common/rpc";
import { loadWebhookConfig } from "./webhook.config";

const UPDATE_URL = "https://dashboard.alchemy.com/api/update-webhook-addresses";
/** Alchemy accepts at most this many addresses per add/remove list. */
export const MAX_ADDRESSES_PER_REQUEST = 500;

export class WebhookAdminError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "WebhookAdminError";
  }
}

type FetchFn = typeof fetch;

/** Registers smart account addresses with an Alchemy address-activity webhook. */
@Injectable()
export class AlchemyWebhookClient {
  private readonly config = loadWebhookConfig();
  fetchImpl: FetchFn = (input, init) => fetch(input, init);

  isConfigured(): boolean {
    return Boolean(this.config.authToken) && Object.keys(this.config.webhookIds).length > 0;
  }

  webhookIdFor(chainId: number): string | undefined {
    return this.config.webhookIds[chainId];
  }

  chainsWithWebhook(): number[] {
    return Object.keys(this.config.webhookIds).map(Number);
  }

  /** Adding an address that is already watched is harmless, which keeps the whole sync safely repeatable. */
  async addAddresses(webhookId: string, addresses: string[]): Promise<void> {
    if (!this.config.authToken) throw new WebhookAdminError("ALCHEMY_AUTH_TOKEN is not set", false);
    if (addresses.length === 0) return;
    if (addresses.length > MAX_ADDRESSES_PER_REQUEST) throw new WebhookAdminError("Too many addresses in one request", false);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await this.fetchImpl(UPDATE_URL, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Alchemy-Token": this.config.authToken },
        body: JSON.stringify({ webhook_id: webhookId, addresses_to_add: addresses, addresses_to_remove: [] }),
        signal: controller.signal
      });
      if (response.ok) return;
      const text = sanitizeRpcMessage(await response.text().catch(() => ""), 160);
      // 4xx other than 429 means our request or token is wrong: retrying the same thing will not help.
      const retryable = response.status === 429 || response.status >= 500 || response.status === 408;
      throw new WebhookAdminError(`Alchemy webhook update failed (HTTP ${response.status}) ${text}`.trim(), retryable);
    } catch (error) {
      if (error instanceof WebhookAdminError) throw error;
      throw new WebhookAdminError(`Alchemy webhook update failed: ${(error as Error).name === "AbortError" ? "timeout" : "network error"}`, true);
    } finally {
      clearTimeout(timer);
    }
  }
}

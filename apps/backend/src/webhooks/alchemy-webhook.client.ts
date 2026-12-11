import { Injectable } from "@nestjs/common";
import { sanitizeRpcMessage } from "../common/rpc";
import { loadWebhookConfig } from "./webhook.config";

/** Alchemy's Notify API (webhook management). Everything the backend does to Alchemy goes through this class. */
export const NOTIFY_BASE_URL = "https://dashboard.alchemy.com/api";
/** Alchemy accepts at most this many addresses in one add/remove list. */
export const MAX_ADDRESSES_PER_REQUEST = 500;

export class WebhookAdminError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly status?: number) {
    super(message);
    this.name = "WebhookAdminError";
  }
}

type FetchFn = typeof fetch;

export interface CreatedWebhook {
  id: string;
  signingKey: string;
}

export interface RemoteWebhook {
  id: string;
  name: string;
  url: string | undefined;
  signingKey: string | undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

@Injectable()
export class AlchemyWebhookClient {
  private readonly config = loadWebhookConfig();
  baseUrl = process.env.ALCHEMY_NOTIFY_BASE_URL?.trim() || NOTIFY_BASE_URL;
  fetchImpl: FetchFn = (input, init) => fetch(input, init);
  timeoutMs = 15_000;

  isConfigured(): boolean {
    return Boolean(this.config.authToken);
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const token = this.config.authToken;
    if (!token) throw new WebhookAdminError("ALCHEMY_AUTH_TOKEN is not set", false);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Alchemy-Token": token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text().catch(() => "");
      if (!response.ok) {
        // 429 and 5xx are the provider's trouble and worth retrying; any other 4xx means our request is wrong, so
        // sending the same thing again will not help.
        const retryable = response.status === 429 || response.status >= 500 || response.status === 408;
        throw new WebhookAdminError(`Alchemy ${method} ${path.split("?")[0]} failed (HTTP ${response.status}) ${this.clean(text, token)}`.trim(), retryable, response.status);
      }
      if (!text) return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return undefined;
      }
    } catch (error) {
      if (error instanceof WebhookAdminError) throw error;
      throw new WebhookAdminError(`Alchemy ${method} ${path.split("?")[0]} failed: ${(error as Error).name === "AbortError" ? "timeout" : "network error"}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  private clean(text: string, token: string): string {
    return sanitizeRpcMessage(text.split(token).join("[redacted]"), 160);
  }

  private parseCreated(result: unknown): CreatedWebhook {
    const data = asObject(asObject(result)?.data);
    const id = typeof data?.id === "string" ? data.id : "";
    const signingKey = typeof data?.signing_key === "string" ? data.signing_key : "";
    if (!id || !signingKey) throw new WebhookAdminError("Alchemy create-webhook returned no id or signing key", false);
    return { id, signingKey };
  }

  async createAddressActivity(input: { network: string; url: string; name: string; addresses: string[] }): Promise<CreatedWebhook> {
    if (input.addresses.length === 0) throw new WebhookAdminError("Refusing to create a webhook without addresses", false);
    return this.parseCreated(await this.request("POST", "/create-webhook", {
      network: input.network,
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: input.url,
      name: input.name,
      addresses: input.addresses
    }));
  }

  /**
   * Custom (GraphQL) webhook. Empty block messages are switched off so the webhook only fires when a log matched.
   * The object form is tried first; if the API rejects it (400) the plain-string form is used. Our receiver also
   * ignores empty messages, so either way an unfiltered block cannot cost more than one cheap request.
   */
  async createGraphql(input: { network: string; url: string; name: string; query: string }): Promise<CreatedWebhook> {
    const base = { network: input.network, webhook_type: "GRAPHQL", webhook_url: input.url, name: input.name };
    try {
      return this.parseCreated(await this.request("POST", "/create-webhook", { ...base, graphql_query: { query: input.query, skip_empty_messages: true } }));
    } catch (error) {
      if (!(error instanceof WebhookAdminError) || error.status !== 400) throw error;
    }
    return this.parseCreated(await this.request("POST", "/create-webhook", { ...base, graphql_query: input.query, skip_empty_messages: true }));
  }

  /** Adding an address that is already watched is harmless, which keeps every reconcile pass safely repeatable. */
  async updateAddresses(webhookId: string, add: string[], remove: string[] = []): Promise<void> {
    if (add.length > MAX_ADDRESSES_PER_REQUEST || remove.length > MAX_ADDRESSES_PER_REQUEST) throw new WebhookAdminError("Too many addresses in one request", false);
    if (add.length === 0 && remove.length === 0) return;
    await this.request("PATCH", "/update-webhook-addresses", { webhook_id: webhookId, addresses_to_add: add, addresses_to_remove: remove });
  }

  /** Creates the variable or adds items to it (items it already has are not added twice). */
  async upsertVariable(name: string, items: string[]): Promise<void> {
    if (items.length === 0) return;
    const path = `/graphql/variables/${encodeURIComponent(name)}`;
    try {
      await this.request("POST", path, { items });
    } catch (error) {
      if (!(error instanceof WebhookAdminError) || error.status !== 400) throw error;
      await this.request("POST", path, { values: items });
    }
  }

  async deleteVariable(name: string): Promise<void> {
    await this.request("DELETE", `/graphql/variables/${encodeURIComponent(name)}`);
  }

  async updateUrl(webhookId: string, url: string): Promise<void> {
    await this.request("PUT", "/update-webhook", { webhook_id: webhookId, webhook_url: url });
  }

  async deleteWebhook(webhookId: string): Promise<void> {
    try {
      await this.request("DELETE", `/delete-webhook?webhook_id=${encodeURIComponent(webhookId)}`);
    } catch (error) {
      // Already gone is the outcome we wanted.
      if (error instanceof WebhookAdminError && error.status === 404) return;
      throw error;
    }
  }

  async listWebhooks(): Promise<RemoteWebhook[]> {
    const data = asObject(await this.request("GET", "/team-webhooks"))?.data;
    if (!Array.isArray(data)) return [];
    const out: RemoteWebhook[] = [];
    for (const item of data) {
      const entry = asObject(item);
      if (!entry || typeof entry.id !== "string") continue;
      out.push({
        id: entry.id,
        name: typeof entry.name === "string" ? entry.name : "",
        url: typeof entry.webhook_url === "string" ? entry.webhook_url : undefined,
        signingKey: typeof entry.signing_key === "string" ? entry.signing_key : undefined
      });
    }
    return out;
  }
}

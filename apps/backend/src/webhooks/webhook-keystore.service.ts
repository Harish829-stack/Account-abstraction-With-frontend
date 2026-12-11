import { Injectable, Logger } from "@nestjs/common";
import { openSecret } from "./webhook-crypto";
import { isWebhookKind, type WebhookKind } from "./webhook-kinds";
import { loadWebhookConfig, type WebhookConfig } from "./webhook.config";
import { WebhookRegistryRepository } from "./webhook-registry.repository";

export interface WebhookOrigin {
  chainId: number | null;
  kind: WebhookKind | null;
}

export interface KeySnapshot {
  /** Signing key by provider webhook id: hand-made ones from the environment plus managed ones from the database. */
  keys: Record<string, string>;
  origins: Map<string, WebhookOrigin>;
}

const TTL_MS = 30_000;

/**
 * Where the receiver gets the keys it verifies deliveries with. Managed webhooks keep theirs encrypted in the database;
 * hand-made ones come from ALCHEMY_WEBHOOK_SIGNING_KEYS. The snapshot is cached briefly and dropped whenever the
 * manager creates or removes a webhook, so a new webhook is accepted at once and a deleted one stops being accepted.
 */
@Injectable()
export class WebhookKeyStore {
  private readonly logger = new Logger(WebhookKeyStore.name);
  private readonly config: WebhookConfig = loadWebhookConfig();
  private cache: { at: number; snapshot: KeySnapshot } | undefined;
  private loading: Promise<KeySnapshot> | undefined;
  now: () => number = () => Date.now();

  constructor(private readonly registry: WebhookRegistryRepository) {}

  invalidate(): void {
    this.cache = undefined;
  }

  async snapshot(): Promise<KeySnapshot> {
    if (this.cache && this.now() - this.cache.at < TTL_MS) return this.cache.snapshot;
    this.loading ??= this.load().finally(() => { this.loading = undefined; });
    const snapshot = await this.loading;
    this.cache = { at: this.now(), snapshot };
    return snapshot;
  }

  private async load(): Promise<KeySnapshot> {
    const keys: Record<string, string> = { ...this.config.signingKeys };
    const origins = new Map<string, WebhookOrigin>();
    for (const [chainId, id] of Object.entries(this.config.webhookIds)) origins.set(id, { chainId: Number(chainId), kind: "ADDRESS_ACTIVITY" });
    for (const id of Object.keys(this.config.signingKeys)) if (!origins.has(id)) origins.set(id, { chainId: null, kind: null });

    const encryptionKey = this.config.encryptionKey;
    if (!encryptionKey) return { keys, origins };
    let rows;
    try {
      rows = await this.registry.listRows({ status: "active" });
    } catch (error) {
      // Without the database only hand-made keys can verify. Failing the delivery makes Alchemy retry later.
      this.logger.warn(`Could not read webhook keys: ${(error as Error).message}`);
      throw error;
    }
    for (const row of rows) {
      if (!row.providerWebhookId || !row.encSigningKey) continue;
      try {
        keys[row.providerWebhookId] = openSecret(encryptionKey, row.encSigningKey, `provider-webhook:${row.name}`);
        origins.set(row.providerWebhookId, { chainId: row.chainId, kind: isWebhookKind(row.kind) ? row.kind : null });
      } catch {
        // A row whose key cannot be opened (wrong encryption key after a rotation, tampering) must never verify.
        this.logger.error(`Signing key of webhook ${row.name} cannot be decrypted; deliveries for it will be rejected`);
      }
    }
    return { keys, origins };
  }
}

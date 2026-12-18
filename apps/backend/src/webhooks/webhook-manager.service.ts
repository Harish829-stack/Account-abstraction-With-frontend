import { runsBackgroundWork } from "../common/process-role";
import { randomUUID } from "node:crypto";
import * as ss from "@aa/smart-sessions";
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { AlchemyWebhookClient, MAX_ADDRESSES_PER_REQUEST, WebhookAdminError, type RemoteWebhook } from "./alchemy-webhook.client";
import { sealSecret } from "./webhook-crypto";
import { WebhookAccountRefresher } from "./webhook-account-refresher.service";
import { WebhookKeyStore } from "./webhook-keystore.service";
import {
  WEBHOOK_KINDS,
  buildGraphqlQuery,
  isGraphqlKind,
  variableItem,
  variableName,
  webhookName,
  type WebhookKind
} from "./webhook-kinds";
import { WebhookRegistryRepository, type PendingAccount, type ProviderWebhookRow } from "./webhook-registry.repository";
import { getDependencyGate, isInfraError } from "../common/dependency-gate";
import { onAccountCreated, setNewAccountsSubscribeFirst } from "../common/account-events";
import { alchemyNetworkFor, loadWebhookConfig, type WebhookConfig } from "./webhook.config";

export interface ReconcileSummary {
  chains: number;
  subscribed: number;
  created: number;
  replaced: number;
  failures: number;
  skipped: number;
}

const WEBHOOK_PATH = "/webhooks/alchemy";
const LOCK_TTL_MS = 5 * 60_000;
const MAX_ROUNDS_PER_KIND = 20;
const MAX_BACKOFF_MS = 30 * 60_000;
/** New accounts registered within this window share one reconcile pass. */
export const WAKE_DEBOUNCE_MS = 1_500;
/** If subscribing takes longer than this, new accounts are read anyway so the wallet never waits on the provider. */
export const WAKE_FALLBACK_MS = 15_000;

/**
 * Keeps Alchemy's webhooks in line with the smart accounts in our database, so nobody has to click through the
 * dashboard and no account is ever left unwatched.
 *
 * Per chain there are three webhooks of different kinds (see ProviderWebhook in the schema), because no single Alchemy
 * webhook type sees everything a smart account does: address activity sees transfers, an EntryPoint log filter sees
 * the account's UserOperations, and a log filter on the account itself sees what the account emits (modules, sessions).
 *
 * Safety rules, in the order they matter:
 *  - An account counts as subscribed only AFTER the provider accepted it. Anything half done is simply repeated next
 *    pass; every provider call used here is idempotent.
 *  - Creating a webhook is not idempotent, so it is serialised by a database lock, the name is reserved first and is
 *    deterministic, and a reservation left behind by a crash is cleaned up by name before anything new is created.
 *  - A GraphQL webhook is only ever created together with its first accounts. An empty topic filter would match every
 *    sender on the EntryPoint.
 *  - When the public URL changes the webhook is moved in place; if the provider refuses, it is replaced and the
 *    accounts re-register. Either way each account is refreshed from chain afterwards, so a gap loses nothing.
 */
@Injectable()
export class WebhookManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookManagerService.name);
  private readonly config: WebhookConfig = loadWebhookConfig();
  private readonly holder = randomUUID();
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private running = false;
  private readonly retryAfter = new Map<string, number>();
  private readonly failureCount = new Map<string, number>();
  private last: { at: string; summary: ReconcileSummary } | null = null;
  private readonly newAccounts = new Map<string, { address: string; chainId: number }>();
  private wakeTimer: NodeJS.Timeout | undefined;
  private stopListening: (() => void) | undefined;

  constructor(
    private readonly registry: WebhookRegistryRepository,
    private readonly client: AlchemyWebhookClient,
    private readonly keyStore: WebhookKeyStore,
    private readonly refresher: WebhookAccountRefresher
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled || !runsBackgroundWork()) return;
    if (!this.config.manage) {
      if (this.config.manageProblem) this.logger.warn(`Managed Alchemy webhooks are off: ${this.config.manageProblem}. Hand-made webhooks still deliver; new accounts are not registered.`);
      return;
    }
    this.logger.log(`Managing Alchemy webhooks for ${this.config.publicUrl}; reconcile every ${this.config.reconcileIntervalMs}ms`);
    // A newly registered account (deployed or not: a counterfactual address receives deposits too) is subscribed
    // within seconds instead of at the next timed pass, then read once.
    this.stopListening = onAccountCreated((account) => this.wake(account));
    setNewAccountsSubscribeFirst(true);
    this.first = setTimeout(() => void this.reconcile(), 2_000);
    this.first.unref?.();
    this.timer = setInterval(() => void this.reconcile(), this.config.reconcileIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopListening?.();
    this.stopListening = undefined;
    setNewAccountsSubscribeFirst(false);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  lastRun() {
    return this.last;
  }

  /** Queues a new account and schedules one debounced pass for everything queued. */
  wake(account: { address: string; chainId: number }): void {
    this.newAccounts.set(`${account.chainId}:${account.address.toLowerCase()}`, account);
    if (this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => void this.runWake(), WAKE_DEBOUNCE_MS);
    this.wakeTimer.unref?.();
  }

  /**
   * Subscribes the queued accounts, then makes sure each one was read: the pass reads every account it subscribed, and
   * any account it could not subscribe (provider down, backoff, lock held elsewhere, slow provider) is read directly.
   * Webhooks then cover what happens next, and the backup poll covers whatever a failed subscription misses.
   */
  async runWake(): Promise<void> {
    this.wakeTimer = undefined;
    if (this.newAccounts.size === 0) return;
    if (this.running) {
      // A pass is in progress and may have listed pending accounts before these existed: try again shortly.
      this.wakeTimer = setTimeout(() => void this.runWake(), WAKE_DEBOUNCE_MS);
      this.wakeTimer.unref?.();
      return;
    }
    const batch = [...this.newAccounts.values()];
    this.newAccounts.clear();
    const refreshed = new Set<string>();
    let fellBack = false;
    const fallback = setTimeout(() => { fellBack = true; void this.readMissing(batch, refreshed); }, WAKE_FALLBACK_MS);
    fallback.unref?.();
    try {
      await this.reconcile(Date.now(), refreshed);
    } finally {
      clearTimeout(fallback);
    }
    if (!fellBack) await this.readMissing(batch, refreshed);
  }

  private async readMissing(batch: Array<{ address: string; chainId: number }>, refreshed: Set<string>): Promise<void> {
    const byChain = new Map<number, string[]>();
    for (const account of batch) {
      const key = `${account.chainId}:${account.address.toLowerCase()}`;
      if (refreshed.has(key)) continue;
      refreshed.add(key);
      byChain.set(account.chainId, [...(byChain.get(account.chainId) ?? []), account.address]);
    }
    for (const [chainId, addresses] of byChain) {
      const result = await this.refresher.refresh(chainId, addresses);
      if (result.failed > 0) this.logger.warn(`First read failed for ${result.failed} new account(s) on chain ${chainId}; the backup poll will read them`);
    }
  }

  /** Clears the failure backoff so the next pass tries everything now (admin "reconcile now"). */
  forget(): void {
    this.retryAfter.clear();
    this.failureCount.clear();
  }

  /** `refreshedOut` collects `${chainId}:${address}` (lowercase) for every account this pass subscribed and read. */
  async reconcile(now = Date.now(), refreshedOut?: Set<string>): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = { chains: 0, subscribed: 0, created: 0, replaced: 0, failures: 0, skipped: 0 };
    if (!this.config.manage || this.running) return summary;
    if (!getDependencyGate().allow("db")) return summary;
    this.running = true;
    try {
      const chainIds = (await this.registry.listActiveChainIds()).filter((chainId) => alchemyNetworkFor(chainId) !== undefined);
      getDependencyGate().success("db");
      for (const chainId of chainIds) {
        summary.chains += 1;
        const touched = new Map<number, string>();
        for (const kind of WEBHOOK_KINDS) {
          const key = `${chainId}:${kind}`;
          if ((this.retryAfter.get(key) ?? 0) > now) { summary.skipped += 1; continue; }
          try {
            const outcome = await this.withLock(key, () => this.reconcileKind(chainId, kind, touched));
            if (outcome === "busy") { summary.skipped += 1; continue; }
            summary.subscribed += outcome.subscribed;
            summary.created += outcome.created;
            summary.replaced += outcome.replaced;
            this.failureCount.delete(key);
          } catch (error) {
            summary.failures += 1;
            const count = (this.failureCount.get(key) ?? 0) + 1;
            this.failureCount.set(key, count);
            const retryable = error instanceof WebhookAdminError ? error.retryable : true;
            // 1 min, 2, 4 ... up to 30 min. A request the provider will never accept waits the maximum.
            const delay = retryable ? Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (count - 1)) : MAX_BACKOFF_MS;
            this.retryAfter.set(key, now + delay);
            this.logger.warn(`Webhook reconcile failed for ${key}: ${(error as Error).message}`);
          }
        }
        // Subscribe first, read state second: anything that happens after this read arrives as an event, anything
        // before it is already in the read.
        if (touched.size > 0) {
          const result = await this.refresher.refresh(chainId, [...touched.values()]);
          for (const address of touched.values()) refreshedOut?.add(`${chainId}:${address.toLowerCase()}`);
          if (result.failed > 0) this.logger.warn(`Initial refresh failed for ${result.failed} account(s) on chain ${chainId}; the backup poll and the next webhook event will refresh them`);
        }
      }
    } catch (error) {
      if (isInfraError(error)) getDependencyGate().failure("db", error);
      summary.failures += 1;
      this.logger.warn(`Webhook reconcile pass failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
      this.last = { at: new Date().toISOString(), summary };
    }
    return summary;
  }

  private async withLock<T>(key: string, job: () => Promise<T>): Promise<T | "busy"> {
    const lockKey = `webhooks:${key}`;
    if (!(await this.registry.tryAcquireLock(lockKey, this.holder, LOCK_TTL_MS))) return "busy";
    try {
      return await job();
    } finally {
      await this.registry.releaseLock(lockKey, this.holder).catch(() => undefined);
    }
  }

  private async reconcileKind(chainId: number, kind: WebhookKind, touched: Map<number, string>) {
    const outcome = { subscribed: 0, created: 0, replaced: 0 };
    const url = `${this.config.publicUrl}${WEBHOOK_PATH}`;
    await this.recoverReserved(chainId, kind);
    outcome.replaced += await this.fixUrlDrift(chainId, kind, url);

    for (let round = 0; round < MAX_ROUNDS_PER_KIND; round += 1) {
      if (!(await this.registry.renewLock(`webhooks:${chainId}:${kind}`, this.holder, LOCK_TTL_MS))) throw new Error("Lost the webhook management lock");
      const pending = await this.registry.listPendingAccounts(chainId, kind, MAX_ADDRESSES_PER_REQUEST);
      if (pending.length === 0) break;

      const rows = await this.registry.listRows({ chainId, kind, status: "active" });
      const target = rows.find((row) => this.config.maxShardAddresses - row.addressCount > 0);
      let row: ProviderWebhookRow;
      let batch: PendingAccount[];
      if (target) {
        batch = pending.slice(0, this.config.maxShardAddresses - target.addressCount);
        await this.addToExisting(target, kind, batch);
        row = target;
      } else {
        batch = pending.slice(0, this.config.maxShardAddresses);
        row = await this.createWebhook(chainId, kind, url, batch);
        outcome.created += 1;
      }
      await this.registry.addSubscriptions({ id: row.id, chainId, kind }, batch.map((account) => account.id));
      for (const account of batch) touched.set(account.id, account.address);
      outcome.subscribed += batch.length;
      if (batch.length === pending.length && pending.length < MAX_ADDRESSES_PER_REQUEST) break;
    }
    return outcome;
  }

  private itemsFor(kind: WebhookKind, batch: PendingAccount[]): string[] {
    return batch.map((account) => variableItem(kind, account.address));
  }

  private async addToExisting(row: ProviderWebhookRow, kind: WebhookKind, batch: PendingAccount[]): Promise<void> {
    if (!row.providerWebhookId) throw new Error(`Webhook row ${row.id} has no provider id`);
    if (isGraphqlKind(kind)) {
      if (!row.variableName) throw new Error(`Webhook row ${row.id} has no variable`);
      await this.client.upsertVariable(row.variableName, this.itemsFor(kind, batch));
    } else {
      await this.client.updateAddresses(row.providerWebhookId, batch.map((account) => account.address.toLowerCase()));
    }
  }

  private async createWebhook(chainId: number, kind: WebhookKind, url: string, batch: PendingAccount[]): Promise<ProviderWebhookRow> {
    const network = alchemyNetworkFor(chainId);
    const encryptionKey = this.config.encryptionKey;
    if (!network || !encryptionKey) throw new WebhookAdminError("Webhook management is not configured for this chain", false);
    const { namespace } = this.config;
    const shard = await this.registry.nextShard(chainId, kind);
    const reserved = await this.registry.reserveRow({ chainId, kind, shard, url, nameFor: (rowId) => webhookName(namespace, chainId, kind, rowId) });

    let variable: string | null = null;
    let created;
    if (isGraphqlKind(kind)) {
      variable = variableName(namespace, chainId, kind, reserved.id);
      await this.client.upsertVariable(variable, this.itemsFor(kind, batch));
      created = await this.client.createGraphql({ network, url, name: reserved.name, query: buildGraphqlQuery(kind, variable, ss.NEXUS.ENTRY_POINT_V07) });
    } else {
      created = await this.client.createAddressActivity({ network, url, name: reserved.name, addresses: batch.map((account) => account.address.toLowerCase()) });
    }
    const completed = await this.registry.completeRow(reserved.id, {
      providerWebhookId: created.id,
      encSigningKey: sealSecret(encryptionKey, created.signingKey, `provider-webhook:${reserved.name}`),
      variableName: variable
    });
    this.keyStore.invalidate();
    this.logger.log(`Created ${kind} webhook ${reserved.name} for chain ${chainId} with ${batch.length} account(s)`);
    return completed;
  }

  /**
   * A row still "creating" at the start of a pass (we hold the lock, so nobody is creating it right now) is what a crash
   * left behind. Nothing was recorded as subscribed for it, so it is safe to remove at the provider by name and start over.
   */
  private async recoverReserved(chainId: number, kind: WebhookKind): Promise<void> {
    const rows = await this.registry.listRows({ chainId, kind, status: "creating" });
    if (rows.length === 0) return;
    let remote: RemoteWebhook[];
    try {
      remote = await this.client.listWebhooks();
    } catch (error) {
      if (error instanceof WebhookAdminError && error.retryable) throw error;
      this.logger.warn(`Could not list provider webhooks to clean up reservations (${(error as Error).message}); dropping the reservations only`);
      remote = [];
    }
    for (const row of rows) {
      for (const webhook of remote.filter((item) => item.name === row.name)) await this.client.deleteWebhook(webhook.id);
      if (isGraphqlKind(kind)) await this.client.deleteVariable(variableName(this.config.namespace, chainId, kind, row.id)).catch(() => undefined);
      await this.registry.deleteRow(row.id);
      this.logger.warn(`Removed unfinished webhook reservation ${row.name}`);
    }
  }

  /** The public URL moved (a new tunnel, a new host). Move the webhook; replace it if the provider will not. */
  private async fixUrlDrift(chainId: number, kind: WebhookKind, url: string): Promise<number> {
    const rows = (await this.registry.listRows({ chainId, kind, status: "active" })).filter((row) => row.url !== url);
    let replaced = 0;
    for (const row of rows) {
      if (!row.providerWebhookId) continue;
      try {
        await this.client.updateUrl(row.providerWebhookId, url);
        await this.registry.setUrl(row.id, url);
        this.logger.log(`Moved webhook ${row.name} to ${url}`);
        continue;
      } catch (error) {
        if (error instanceof WebhookAdminError && error.retryable) throw error;
        this.logger.warn(`Provider refused to move webhook ${row.name} (${(error as Error).message}); replacing it`);
      }
      await this.client.deleteWebhook(row.providerWebhookId);
      if (isGraphqlKind(kind) && row.variableName) await this.client.deleteVariable(row.variableName).catch(() => undefined);
      // Deleting the row removes its subscriptions, so its accounts register with the replacement in this same pass.
      await this.registry.deleteRow(row.id);
      this.keyStore.invalidate();
      replaced += 1;
    }
    return replaced;
  }
}

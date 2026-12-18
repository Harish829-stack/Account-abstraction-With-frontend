/**
 * In-process notification that a smart account row was just created. The accounts module cannot depend on the sync
 * module (the dependency runs the other way), so creation is announced here and the sync module listens, the same
 * way the indexer and webhook modules share `webhook-path`. A new account then gets its first read immediately
 * instead of waiting for the next scheduler pass, and the webhook manager registers its address with the provider.
 */
type Listener = (account: { address: string; chainId: number }) => void;
const listeners = new Set<Listener>();

export function onAccountCreated(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function announceAccountCreated(account: { address: string; chainId: number }): void {
  for (const listener of listeners) {
    try { listener(account); } catch { /* a listener must never fail an upsert */ }
  }
}

/**
 * Set by the webhook manager while it registers new accounts with the provider in this process. It then owns the
 * first read (subscribe first, read second), so the sync scheduler skips its immediate read instead of reading twice.
 * In an API-only process (no manager) this stays false and the scheduler reads at once, as before.
 */
let subscribeFirst = false;

export function setNewAccountsSubscribeFirst(value: boolean): void {
  subscribeFirst = value;
}

export function newAccountsSubscribeFirst(): boolean {
  return subscribeFirst;
}
